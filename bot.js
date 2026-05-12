console.log('🔄 Загрузка модулей...');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const OpenAITranslator = require('./openai-translator');
const OpenAITranscriber = require('./openai-transcriber');
const fs = require('fs');
const NodeCache = require('node-cache');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const qrcodeWeb = require('qrcode');
const { ProxyAgent, setGlobalDispatcher } = require('undici');

// Кеш для метаданных групп (TTL 60 секунд)
const groupCache = new NodeCache({ stdTTL: 60, checkperiod: 120 });

console.log('✅ Модули загружены');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

server.listen(7777, () => {
    console.log('🌐 Веб-интерфейс запущен на http://localhost:7777');
});

let currentQR = null;
let connectionStatus = 'Ожидание запуска... / 等待运行...';
let globalSock = null;
let isTranslatorEnabled = false;

io.on('connection', (socket) => {
    socket.emit('status', connectionStatus);
    if (currentQR) {
        socket.emit('qr', currentQR);
    }
    socket.on('logout', async () => {
        console.log('Пользователь запросил отключение через веб-интерфейс');
        if (globalSock) {
            try {
                await globalSock.logout('User disabled');
            } catch (err) {
                console.log('Ошибка при выходе:', err.message);
            }
        }
    });
});

// Загрузка конфигурации из config.json
const config = require('./config.json');

// Настройка HTTP-прокси (глобально через undici — перехватывает весь fetch, включая OpenAI SDK v5)
if (config.proxy_enabled && config.proxy) {
    const globalProxyAgent = new ProxyAgent(config.proxy);
    setGlobalDispatcher(globalProxyAgent);
    console.log('🌐 Прокси включен (global fetch):', config.proxy);
} else {
    console.log('🔒 Прокси отключен (proxy_enabled: false)');
}

// Создаем экземпляр OpenAI переводчика
const translator = new OpenAITranslator(config.openai_api_key);
const transcriber = new OpenAITranscriber(config.openai_api_key);

// ================= СИСТЕМА ОЧЕРЕДЕЙ ================= //
class MessageQueue {
    constructor(maxConcurrent = 5, timeout = 30000) {
        this.queue = [];
        this.processing = new Set();
        this.maxConcurrent = maxConcurrent;
        this.timeout = timeout;
        this.stats = {
            processed: 0,
            failed: 0,
            queued: 0,
            avgProcessTime: 0
        };
    }

    async add(messageHandler, priority = 0) {
        return new Promise((resolve, reject) => {
            const task = {
                handler: messageHandler,
                resolve,
                reject,
                priority,
                timestamp: Date.now(),
                timeoutId: setTimeout(() => {
                    reject(new Error('Message processing timeout'));
                    this.removeFromQueue(task);
                }, this.timeout)
            };

            this.queue.push(task);
            this.stats.queued++;
            this.queue.sort((a, b) => b.priority - a.priority);
            this.processNext();
        });
    }

    async processNext() {
        if (this.processing.size >= this.maxConcurrent || this.queue.length === 0) {
            return;
        }

        const task = this.queue.shift();
        if (!task) return;

        this.processing.add(task);
        const startTime = Date.now();

        try {
            const result = await task.handler();
            clearTimeout(task.timeoutId);
            task.resolve(result);
            this.stats.processed++;

            const processTime = Date.now() - startTime;
            this.stats.avgProcessTime = (this.stats.avgProcessTime + processTime) / 2;

        } catch (error) {
            clearTimeout(task.timeoutId);
            task.reject(error);
            this.stats.failed++;
            console.error('❌ Ошибка обработки сообщения:', error.message);
        } finally {
            this.processing.delete(task);
            this.processNext(); // Обрабатываем следующее сообщение
        }
    }

    removeFromQueue(task) {
        const index = this.queue.indexOf(task);
        if (index > -1) {
            this.queue.splice(index, 1);
        }
        this.processing.delete(task);
    }

    getStats() {
        return {
            ...this.stats,
            queueLength: this.queue.length,
            processing: this.processing.size
        };
    }
}

// Создаем глобальную очередь сообщений
// Создаем глобальную очередь сообщений
const messageQueue = new MessageQueue(5, 25000); // Максимум 5 одновременных обработок, таймаут 25 сек

// ================= ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ================= //

// Функция для нормализации номеров
function normalizePhone(phone) {
    let cleaned = phone.replace(/\D/g, '');
    if (cleaned.startsWith('8') && cleaned.length === 11) cleaned = '7' + cleaned.slice(1);
    return cleaned;
}

/**
 * Удаляет упоминания из текста и возвращает чистый текст для перевода
 * @param {string} text - Исходный текст сообщения
 * @param {Array} mentions - Массив JID упомянутых пользователей
 * @returns {Object} - { cleanText: текст без упоминаний, mentionData: данные упоминаний }
 */
function removeMentions(text, mentions) {
    if (!mentions || mentions.length === 0) {
        return { cleanText: text, mentionData: [] };
    }

    let cleanText = text;
    const mentionData = [];

    // Сохраняем данные о каждом упоминании
    mentions.forEach((jid) => {
        const phoneNumber = jid.split('@')[0];
        const name = phoneNumber; // В Baileys имя не всегда доступно сразу в mentions

        mentionData.push({
            jid,
            phoneNumber,
            name
        });

        // Удаляем упоминание в формате @номер
        const phonePattern = new RegExp(`@${phoneNumber}\\s*`, 'g');
        cleanText = cleanText.replace(phonePattern, '');
    });

    // Удаляем все упоминания в формате @~имя~ (если есть)
    cleanText = cleanText.replace(/@~[^~]*~\s*/g, '');

    // Удаляем упоминания в формате @число
    cleanText = cleanText.replace(/@\d+\s*/g, '');

    // Убираем лишние пробелы
    cleanText = cleanText.replace(/\s+/g, ' ').trim();

    return { cleanText, mentionData };
}

/**
 * Добавляет упоминания в начало переведенного текста
 * @param {string} translatedText - Переведенный текст
 * @param {Array} mentionData - Данные упоминаний из removeMentions
 * @returns {string} - Текст с упоминаниями в начале
 */
function addMentionsToStart(translatedText, mentionData) {
    if (!mentionData || mentionData.length === 0) {
        return translatedText;
    }

    // Формируем строку с упоминаниями для начала сообщения
    const mentionString = mentionData
        .map(({ phoneNumber }) => `@${phoneNumber}`)
        .join(' ');

    return `${mentionString} ${translatedText}`;
}

// ================= ОСНОВНАЯ ЛОГИКА ================= //

async function startSock() {
    connectionStatus = 'Инициализация WA... / 初始化 WA...';
    io.emit('status', connectionStatus);

    const { state, saveCreds } = await useMultiFileAuthState('baileys_auth_info');
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`using WA v${version.join('.')}, isLatest: ${isLatest}`);

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false, // Мы используем qrcode-terminal отдельно
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        generateHighQualityLinkPreview: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        retryRequestDelayMs: 5000,
        keepAliveIntervalMs: 10000,
        syncFullHistory: false, // Отключаем полную синхронизацию истории для ускорения
    });
    globalSock = sock;

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            qrcode.generate(qr, { small: true });
            console.log('🔑 Отсканируйте QR-код в WhatsApp');
            qrcodeWeb.toDataURL(qr, { errorCorrectionLevel: 'M' }, (err, url) => {
                if (!err) {
                    currentQR = url;
                    connectionStatus = 'Ожидание сканирования... / 等待扫描...';
                    io.emit('qr', currentQR);
                    io.emit('status', connectionStatus);
                }
            });
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('🔌 Соединение закрыто по причине:', lastDisconnect.error, ', повторное подключение:', shouldReconnect);

            currentQR = null;
            io.emit('qr', null);

            if (shouldReconnect) {
                connectionStatus = 'Переподключение... / 重新连接中...';
                io.emit('status', connectionStatus);
                setTimeout(startSock, 2000);
            } else {
                connectionStatus = 'Отключено. Ожидание запуска... / 已断开。等待运行...';
                io.emit('status', connectionStatus);
                console.log('❌ Вы вышли из системы. Удаляем папку baileys_auth_info и перезапускаем бота.');
                try {
                    fs.rmSync('baileys_auth_info', { recursive: true, force: true });
                } catch (e) { }
                setTimeout(startSock, 2000);
            }
        } else if (connection === 'open') {
            console.log('✅ Соединение открыто');
            const botId = sock.user.id.split(':')[0];
            console.log('🤖 Бот готов! Номер:', botId);
            console.log('⚡ Добавьте бота в группу как администратора');

            currentQR = null;
            connectionStatus = 'Подключено / 已连接';
            io.emit('qr', null);
            io.emit('status', connectionStatus);
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0];
        if (!msg.message) return;

        const messageType = Object.keys(msg.message)[0];
        // Получаем текст сообщения из разных типов
        const text = msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption || '';

        // Пропускаем свои сообщения, если это не команды
        if (msg.key.fromMe && !text.startsWith('!')) return;

        const isGroup = msg.key.remoteJid.endsWith('@g.us');
        const sender = msg.key.participant || msg.key.remoteJid;
        const senderPhone = msg.key.fromMe ? sock.user.id.split(':')[0] : sender.split('@')[0].split(':')[0];

        if (text === '!start' || text === '!stop') {
            const botId = sock.user.id.split(':')[0];
            let admins = [];
            try {
                const dynamicConfig = JSON.parse(require('fs').readFileSync('./config.json', 'utf8'));
                admins = (dynamicConfig.admins || []).map(String);
            } catch (e) {
                console.error('Ошибка чтения config.json:', e);
            }
            if (senderPhone === botId || admins.includes(senderPhone)) {
                if (text === '!start') {
                    isTranslatorEnabled = true;
                    await sock.sendMessage(msg.key.remoteJid, { text: '✅ Переводчик включен!' }, { quoted: msg });
                } else {
                    isTranslatorEnabled = false;
                    await sock.sendMessage(msg.key.remoteJid, { text: '❌ Переводчик отключен!' }, { quoted: msg });
                }
            } else {
                await sock.sendMessage(msg.key.remoteJid, { text: '⛔ У вас нет прав для выполнения этой команды.' }, { quoted: msg });
            }
            return;
        }

        // Отладочное логирование
        // console.log(`\n📨 [${new Date().toLocaleTimeString()}] Получено сообщение:`);
        // console.log(`   От: ${msg.key.remoteJid}`);
        // console.log(`   Автор: ${sender}`);
        // console.log(`   Текст: "${text}"`);
        // console.log(`   Тип: ${messageType}`);
        // console.log(`   Группа: ${isGroup ? 'Да' : 'Нет'}`);

        // Команды
        if (text === '!clearcache') {
            const result = translator.clearCache();
            await sock.sendMessage(msg.key.remoteJid, { text: `🧹 Кеш переводов очищен!\nУдалено записей: ${result.cleared}` }, { quoted: msg });
            return;
        }

        if (text === '!debug' || text === '!stats') {
            const queueStats = messageQueue.getStats();
            const translatorStats = translator.getStats();
            const uptime = process.uptime();
            const memUsage = process.memoryUsage();

            let response = `🤖 Статус бота:\n`;
            response += `📱 JID: ${sock.user.id}\n`;
            response += `⏱️ Время работы: ${Math.floor(uptime / 3600)}ч ${Math.floor((uptime % 3600) / 60)}м\n`;
            response += `📊 Память: ${Math.round(memUsage.heapUsed / 1024 / 1024)}MB\n\n`;

            response += `📋 Очередь сообщений:\n`;
            response += `• В очереди: ${queueStats.queueLength}\n`;
            response += `• Обрабатывается: ${queueStats.processing}\n`;
            response += `• Обработано: ${queueStats.processed}\n`;
            response += `• Ошибок: ${queueStats.failed}\n`;
            response += `• Среднее время: ${Math.round(queueStats.avgProcessTime)}мс\n\n`;

            response += `🔄 Переводчик:\n`;
            response += `• Запросов: ${translatorStats.requests}\n`;
            response += `• Попаданий в кеш: ${translatorStats.cacheHitRate}\n`;
            response += `• Пропущено пустых: ${translatorStats.skippedEmpty}\n`;
            response += `• Дедуплицировано: ${translatorStats.deduplicatedRequests}\n`;
            response += `• Ошибок: ${translatorStats.errors}\n`;
            response += `• Среднее время API: ${Math.round(translatorStats.avgResponseTime)}мс\n`;
            response += `• Активных запросов: ${translatorStats.pendingRequests}\n\n`;

            response += `📦 Версия Baileys: ${version.join('.')}\n\n`;
            response += `💡 Команды: !stats, !clearcache`;

            await sock.sendMessage(msg.key.remoteJid, { text: response }, { quoted: msg });
            return;
        }

        // Обработка групповых сообщений
        if (isGroup && isTranslatorEnabled) {
            if (text && text.trim().length > 0) {
                messageQueue.add(async () => {
                    return await processGroupMessage(sock, msg, text);
                }, 1).catch(error => {
                    console.error('❌ Ошибка добавления в очередь (текст):', error.message);
                });
            } else if (msg.message.audioMessage) {
                messageQueue.add(async () => {
                    return await processGroupAudio(sock, msg);
                }, 1).catch(error => {
                    console.error('❌ Ошибка добавления в очередь (аудио):', error.message);
                });
            }
        }
    });
}

// ================= Функция обработки групповых сообщений ================= //
async function processGroupMessage(sock, msg, text) {
    const startTime = Date.now();
    const jid = msg.key.remoteJid;
    const sender = msg.key.participant;

    try {
        console.log(`\n🔄 [${new Date().toLocaleTimeString()}] Обработка сообщения от ${sender}`);

        // Проверка прав администратора
        let isBotAdmin = false;
        try {
            // Пытаемся получить метаданные из кеша
            let groupMetadata = groupCache.get(jid);
            if (!groupMetadata) {
                groupMetadata = await sock.groupMetadata(jid);
                groupCache.set(jid, groupMetadata);
            }

            const botId = sock.user.id.split(':')[0] + '@s.whatsapp.net';

            // Проверяем, есть ли бот в участниках и является ли админом
            const botParticipant = groupMetadata.participants.find(p => {
                const botUser = botId.split('@')[0];

                // Проверяем ID (стандартный случай)
                const pUser = p.id.split('@')[0].split(':')[0];
                if (pUser === botUser) return true;

                // Проверяем phoneNumber (случай с LID)
                if (p.phoneNumber) {
                    const pPhone = p.phoneNumber.split('@')[0].split(':')[0];
                    if (pPhone === botUser) return true;
                }

                return false;
            });

            isBotAdmin = !!(botParticipant && (botParticipant.admin === 'admin' || botParticipant.admin === 'superadmin'));
        } catch (e) {
            console.warn('⚠️ Не удалось получить участников группы или определить права:', e.message);
        }

        if (!isBotAdmin) {
            console.log('⚠️ Бот не админ в группе. Обработка сообщений отключена по требованию.');
            return;
        }

        // Получаем упоминания
        // В Baileys упоминания приходят в msg.message.extendedTextMessage.contextInfo.mentionedJid
        const mentions = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
        console.log(`📌 Найдено упоминаний: ${mentions.length}`);

        // Удаляем упоминания из текста перед переводом
        const { cleanText, mentionData } = removeMentions(text, mentions);

        // Перевод через OpenAI API
        const translation = await translator.translate(cleanText);

        // Если перевод не выполнен
        if (translation === null) {
            console.log('⏭️ Сообщение пропущено переводчиком, ответ не отправляется');
            return { success: true, skipped: true };
        }

        // Добавляем упоминания в начало переведенного текста
        const finalTranslation = addMentionsToStart(translation, mentionData);

        // Формируем массив контактов для mentions в ответе
        const replyMentions = mentionData.map(m => m.jid);

        // Отправка результата
        await sock.sendMessage(jid, {
            text: finalTranslation,
            mentions: replyMentions
        }, { quoted: msg });

        const processTime = Date.now() - startTime;
        console.log(`✅ Сообщение обработано за ${processTime}мс`);

        return { success: true, processTime };

    } catch (error) {
        const processTime = Date.now() - startTime;
        console.error(`❌ Ошибка обработки сообщения (${processTime}мс):`, error.message);
        throw error;
    }
}

// ================= Функция обработки голосовых сообщений ================= //
async function processGroupAudio(sock, msg) {
    const startTime = Date.now();
    const jid = msg.key.remoteJid;
    const sender = msg.key.participant;

    try {
        console.log(`\n🎙️ [${new Date().toLocaleTimeString()}] Обработка голосового сообщения от ${sender}`);

        // Проверка прав администратора (копируем логику из processGroupMessage)
        let isBotAdmin = false;
        try {
            let groupMetadata = groupCache.get(jid);
            if (!groupMetadata) {
                groupMetadata = await sock.groupMetadata(jid);
                groupCache.set(jid, groupMetadata);
            }

            const botId = sock.user.id.split(':')[0] + '@s.whatsapp.net';
            const botParticipant = groupMetadata.participants.find(p => {
                const botUser = botId.split('@')[0];
                const pUser = p.id.split('@')[0].split(':')[0];
                if (pUser === botUser) return true;
                if (p.phoneNumber) {
                    const pPhone = p.phoneNumber.split('@')[0].split(':')[0];
                    if (pPhone === botUser) return true;
                }
                return false;
            });

            isBotAdmin = !!(botParticipant && (botParticipant.admin === 'admin' || botParticipant.admin === 'superadmin'));
        } catch (e) {
            console.warn('⚠️ Не удалось проверить права админа:', e.message);
        }

        if (!isBotAdmin) {
            console.log('⚠️ Бот не админ. Пропуск голосового сообщения.');
            return;
        }

        // Скачивание аудио
        console.log('📥 Скачивание аудио...');
        const buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            {
                logger: pino({ level: 'silent' }),
                reuploadRequest: sock.updateMediaMessage
            }
        );

        if (!buffer) {
            console.log('❌ Не удалось скачать аудио');
            return;
        }

        // Транскрибация
        const transcription = await transcriber.transcribe(buffer);

        if (!transcription) {
            console.log('❌ Не удалось распознать текст');
            return;
        }

        console.log(`📝 Распознанный текст: "${transcription}"`);

        // Проверка языка
        const detectedLang = OpenAITranslator.detectLanguage(transcription);
        if (detectedLang === 'auto') {
            console.log('⚠️ Язык не распознан как RU или ZH. Пропуск сообщения.');
            return { success: true, skipped: true };
        }

        // Перевод транскрипции
        const translation = await translator.translate(transcription);

        let responseText = `🗣️ ${transcription}`;

        if (translation && translation !== transcription) {
            responseText += `\n\n🌐 ${translation}`;
        }

        // Отправка результата
        await sock.sendMessage(jid, {
            text: responseText
        }, { quoted: msg });

        const processTime = Date.now() - startTime;
        console.log(`✅ Голосовое сообщение обработано за ${processTime}мс`);

        return { success: true, processTime };

    } catch (error) {
        const processTime = Date.now() - startTime;
        console.error(`❌ Ошибка обработки голосового сообщения (${processTime}мс):`, error.message);
        throw error;
    }
}

// ================= МОНИТОРИНГ ================= //
function logPerformanceStats() {
    const queueStats = messageQueue.getStats();
    const translatorStats = translator.getStats();
    const uptime = process.uptime();
    const memUsage = process.memoryUsage();

    console.log('\n📊 === СТАТИСТИКА ПРОИЗВОДИТЕЛЬНОСТИ ===');
    console.log(`⏱️  Время работы: ${Math.floor(uptime / 3600)}ч ${Math.floor((uptime % 3600) / 60)}м`);
    console.log(`💾 Память: ${Math.round(memUsage.heapUsed / 1024 / 1024)}MB (RSS: ${Math.round(memUsage.rss / 1024 / 1024)}MB)`);
    console.log(`📋 Очередь: ${queueStats.queueLength} в ожидании, ${queueStats.processing} обрабатывается`);
    console.log(`✅ Обработано: ${queueStats.processed} сообщений (ошибок: ${queueStats.failed})`);
    console.log(`🔄 API: ${translatorStats.requests} переводов, кеш: ${translatorStats.cacheHitRate}`);
    console.log(`⚡ Производительность: очередь ${Math.round(queueStats.avgProcessTime)}мс, API ${Math.round(translatorStats.avgResponseTime)}мс`);
    console.log('==========================================\n');
}

// Логируем статистику каждые 10 минут
setInterval(logPerformanceStats, 600000);

// Запуск
startSock();

// Обработка ошибок
process.on('uncaughtException', (err) => {
    console.error('❌ Необработанное исключение:', err);
});

process.on('unhandledRejection', (err) => {
    console.error('❌ Необработанное отклонение промиса:', err);
});
