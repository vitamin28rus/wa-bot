const { OpenAI } = require('openai');
const fs = require('fs');
const path = require('path');
const os = require('os');

module.exports = class OpenAITranscriber {
    constructor(apiKey, httpAgent = null) {
        const clientOptions = {
            apiKey: apiKey,
            timeout: 60000, // 60 секунд таймаут для аудио
            maxRetries: 2
        };
        if (httpAgent) {
            clientOptions.httpAgent = httpAgent;
        }
        this.openai = new OpenAI(clientOptions);
    }

    /**
     * Транскрибирует аудиофайл в текст
     * @param {Buffer} audioBuffer - Буфер аудиофайла
     * @returns {Promise<string|null>} - Текст транскрипции или null в случае ошибки
     */
    async transcribe(audioBuffer) {
        // Создаем временный файл, так как OpenAI API требует поток файла
        const tempFilePath = path.join(os.tmpdir(), `wa-audio-${Date.now()}.ogg`);

        try {
            // Записываем буфер во временный файл
            await fs.promises.writeFile(tempFilePath, audioBuffer);

            console.log('🎙️ Отправка аудио на транскрибацию...');
            const startTime = Date.now();

            const response = await this.openai.audio.transcriptions.create({
                file: fs.createReadStream(tempFilePath),
                model: "gpt-4o-mini-transcribe",
            });

            const duration = Date.now() - startTime;
            console.log(`✅ Транскрибация выполнена за ${duration}мс`);

            return response.text;

        } catch (error) {
            console.error('❌ Ошибка транскрибации:', error.message);
            return null;
        } finally {
            // Удаляем временный файл
            try {
                if (fs.existsSync(tempFilePath)) {
                    await fs.promises.unlink(tempFilePath);
                }
            } catch (cleanupError) {
                console.error('⚠️ Не удалось удалить временный файл:', cleanupError.message);
            }
        }
    }
};
