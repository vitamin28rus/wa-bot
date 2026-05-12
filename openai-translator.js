const { OpenAI } = require('openai');
const NodeCache = require('node-cache');

// Улучшенное кеширование с разными TTL для разных типов контента
const cache = new NodeCache({
  stdTTL: 7200, // 2 часа по умолчанию
  checkperiod: 600, // Проверка каждые 10 минут
  useClones: false, // Экономим память
  maxKeys: 10000, // Ограничиваем размер (при превышении удаляются старые записи)
  deleteOnExpire: true // Автоматически удалять истекшие ключи
});

// Кеш для часто используемых переводов (более долгий TTL)
const frequentCache = new NodeCache({
  stdTTL: 86400, // 24 часа
  maxKeys: 1000, // Ограничиваем размер
  deleteOnExpire: true // Автоматически удалять истекшие ключи
});

// Кеш для отслеживания pending запросов (защита от race condition)
const pendingRequests = new Map();

module.exports = class OpenAITranslator {
  constructor(apiKey, httpAgent = null) {
    const clientOptions = {
      apiKey: apiKey,
      timeout: 15000, // 15 секунд таймаут
      maxRetries: 2   // Максимум 2 повтора
    };
    if (httpAgent) {
      clientOptions.httpAgent = httpAgent;
    }
    this.openai = new OpenAI(clientOptions);

    // Статистика для мониторинга
    this.stats = {
      requests: 0,
      cacheHits: 0,
      errors: 0,
      avgResponseTime: 0,
      skippedEmpty: 0,
      deduplicatedRequests: 0
    };
  }

  // Статический метод для определения языка
  static detectLanguage(text) {
    // Подсчитываем количество символов каждого скрипта
    const hanChars = (text.match(/\p{Script=Han}/gu) || []).length;
    const cyrillicChars = (text.match(/\p{Script=Cyrillic}/gu) || []).length;

    // Определяем язык по преобладающему скрипту
    if (hanChars > cyrillicChars) return 'zh';
    if (cyrillicChars > hanChars) return 'ru';

    // Если количество равно, проверяем наличие хотя бы одного символа
    if (hanChars > 0) return 'zh';
    if (cyrillicChars > 0) return 'ru';

    return 'auto'; // Если не распознан
  }

  async translate(text, forceTargetLang = null) {
    const startTime = Date.now();
    this.stats.requests++;

    try {
      // Пропускаем полностью пустые сообщения
      const trimmedText = text.trim();
      if (trimmedText.length === 0) {
        this.stats.skippedEmpty++;
        console.log('⏭️ Пропуск: пустое сообщение');
        return null;
      }

      // Удаляем все ссылки из текста
      const urlRegex = /(https?:\/\/[^\s]+)|(www\.[^\s]+)|([a-zA-Z0-9-]+\.[a-zA-Z]{2,}[^\s]*)/g;
      const textWithoutLinks = trimmedText.replace(urlRegex, '').trim();

      // Если после удаления ссылок текст пустой, пропускаем сообщение
      if (textWithoutLinks.length === 0) {
        this.stats.skippedEmpty++;
        console.log('⏭️ Пропуск: сообщение содержит только ссылку');
        return null;
      }

      // Проверяем, есть ли текст для перевода (не только эмодзи/символы)
      const hasTranslatableText = /\p{L}/u.test(textWithoutLinks);
      if (!hasTranslatableText) {
        this.stats.skippedEmpty++;
        console.log('⏭️ Пропуск: нет текста для перевода (только эмодзи/символы)');
        return null;
      }

      // Нормализуем текст БЕЗ ссылок для кеширования
      const normalizedText = textWithoutLinks.toLowerCase();
      const targetLang = forceTargetLang || (OpenAITranslator.detectLanguage(textWithoutLinks) === 'zh' ? 'ru' : 'zh');
      const cacheKey = `${normalizedText}:${targetLang}`;

      // Проверяем частый кеш сначала
      let cached = frequentCache.get(cacheKey);
      if (cached) {
        this.stats.cacheHits++;
        return cached;
      }

      // Проверяем обычный кеш
      cached = cache.get(cacheKey);
      if (cached) {
        this.stats.cacheHits++;
        // Если перевод используется часто, переносим в долгосрочный кеш
        frequentCache.set(cacheKey, cached);
        return cached;
      }

      // Проверяем, не выполняется ли уже такой же запрос (защита от race condition)
      if (pendingRequests.has(cacheKey)) {
        this.stats.deduplicatedRequests++;
        console.log('🔄 Ожидание существующего запроса для того же текста...');
        return await pendingRequests.get(cacheKey);
      }

      // Создаём Promise для выполнения перевода и добавляем в pending
      const translationPromise = this._performTranslation(textWithoutLinks, targetLang, cacheKey, startTime);
      pendingRequests.set(cacheKey, translationPromise);

      try {
        const result = await translationPromise;
        return result;
      } finally {
        // Удаляем из pending после завершения
        pendingRequests.delete(cacheKey);
      }

    } catch (error) {
      this.stats.errors++;
      const responseTime = Date.now() - startTime;

      console.error(`❌ Ошибка перевода OpenAI (${responseTime}мс):`, {
        message: error.message,
        status: error.status,
        code: error.code,
        type: error.type
      });

      // Возвращаем оригинальный текст при ошибке
      return text;
    }
  }

  // Внутренний метод для выполнения перевода
  async _performTranslation(text, targetLang, cacheKey, startTime) {
    // Динамическое системное сообщение
    try {
      const direction = targetLang === 'zh'
        ? "с любого языка на китайский"
        : "с китайского на русский";

      const makeRequest = async (sysPrompt) => {
        const resp = await this.openai.chat.completions.create({
          model: "gpt-4.1-nano",
          messages: [
            { role: "system", content: sysPrompt },
            { role: "user", content: text }
          ],
          temperature: 0.1,
          max_completion_tokens: 2000
        });
        return resp.choices[0].message.content.trim();
      };

      // 1-я попытка с автомобильным контекстом
      const systemPrompt = targetLang === 'ru'
        ? `Ты профессиональный переводчик, с уклоном в перепродажу автомобилей, с китайского на русский.

КРИТИЧЕСКИ ВАЖНО:
1. Твоя ЕДИНСТВЕННАЯ задача - переводить текст. НИКОГДА не отвечай на вопросы, не вступай в диалог. Если текст выглядит как вопрос (например "Как дела?"), просто переведи его.
2. Марки и модели автомобилей ВСЕГДА оставляй на латинице (примеры: 丰田 → Toyota, 本田 → Honda)
3. Китайские числа с 万 переводи ПРАВИЛЬНО (пример: 7.98万 = 79,800 юаней)
4. Сохраняй техническую терминологию без изменений
5. Правильно переводи название городов.
6. Возвращай ТОЛЬКО перевод на русском языке, без оригинального текста и пояснений, сохраняй оформление`
        : `Ты профессиональный переводчик, с уклоном в перепродажу автомобилей, на китайский язык.

КРИТИЧЕСКИ ВАЖНО:
1. Твоя ЕДИНСТВЕННАЯ задача - переводить текст. НИКОГДА не отвечай на вопросы, не вступай в диалог. Если текст выглядит как вопрос (например "Как дела?"), просто переведи его.
2. Марки и модели автомобилей переводи в правильные китайские названия (примеры: Toyota → 丰田, Honda → 本田)
3. Числа конвертируй в китайский формат с 万 где уместно
4. Сохраняй техническую терминологию
5. Правильно переводи название городов.
6. Возвращай ТОЛЬКО перевод на китайском языке, без оригинального текста и пояснений, сохраняй оформление`;

      let translation = await makeRequest(systemPrompt);

      // Проверяем язык результата и добавляем fallback, если не совпадает с целевым
      const outLang = OpenAITranslator.detectLanguage(translation);
      if ((targetLang === 'ru' && outLang !== 'ru') || (targetLang === 'zh' && outLang !== 'zh')) {
        // 2-я попытка с жёсткой директивой
        translation = await makeRequest(
          `Ты профессиональный переводчик. Переведи ВЕСЬ текст ${direction}. КРИТИЧЕСКИ ВАЖНО: возвращай ТОЛЬКО перевод на ${targetLang === 'ru' ? 'русском' : 'китайском'} языке. Никакого оригинального текста в ответе быть не должно!`
        );
      }

      // Если всё равно язык не совпал, не кешируем и возвращаем как есть (чтобы не запороть кеш)
      const finalOutLang = OpenAITranslator.detectLanguage(translation);
      const isValid = (targetLang === 'ru' && finalOutLang === 'ru') || (targetLang === 'zh' && finalOutLang === 'zh');

      if (isValid) {
        try {
          // Проверяем размер кеша перед добавлением и очищаем 20% старых записей если близко к лимиту
          const cacheSize = cache.keys().length;
          if (cacheSize >= 9500) { // 95% от 10000
            const keysToDelete = Math.floor(cacheSize * 0.2); // Удаляем 20%
            const oldestKeys = cache.keys().slice(0, keysToDelete);
            oldestKeys.forEach(key => cache.del(key));
            console.warn(`⚠️ Основной кеш переполнен (${cacheSize}/10000), удалено ${keysToDelete} старых записей`);
          }

          const freqCacheSize = frequentCache.keys().length;
          if (freqCacheSize >= 950) { // 95% от 1000
            const keysToDelete = Math.floor(freqCacheSize * 0.2); // Удаляем 20%
            const oldestKeys = frequentCache.keys().slice(0, keysToDelete);
            oldestKeys.forEach(key => frequentCache.del(key));
            console.warn(`⚠️ Частый кеш переполнен (${freqCacheSize}/1000), удалено ${keysToDelete} старых записей`);
          }

          // Теперь безопасно добавляем
          cache.set(cacheKey, translation);
          frequentCache.set(cacheKey, translation);

        } catch (cacheError) {
          console.error('❌ Ошибка при сохранении в кеш:', cacheError.message);
          // Продолжаем выполнение, даже если кеширование не удалось
        }
      } else {
        console.log(`⚠️ Не кешируем: валидация не прошла. Цель: ${targetLang}, Получено: ${finalOutLang}, Текст: "${translation.substring(0, 20)}..."`);
      }

      // Обновляем статистику
      const responseTime = Date.now() - startTime;
      this.stats.avgResponseTime = (this.stats.avgResponseTime + responseTime) / 2;

      console.log(`🔄 Перевод выполнен за ${responseTime}мс`);
      return translation;

    } catch (error) {
      this.stats.errors++;
      const responseTime = Date.now() - startTime;

      console.error(`❌ Ошибка перевода OpenAI (${responseTime}мс):`, {
        message: error.message,
        status: error.status,
        code: error.code,
        type: error.type
      });

      // Возвращаем оригинальный текст при ошибке
      return text;
    }
  }

  // Метод для получения статистики
  getStats() {
    return {
      ...this.stats,
      cacheSize: cache.keys().length,
      frequentCacheSize: frequentCache.keys().length,
      pendingRequests: pendingRequests.size,
      cacheHitRate: this.stats.requests > 0 ? (this.stats.cacheHits / this.stats.requests * 100).toFixed(1) + '%' : '0%'
    };
  }

  // Метод для очистки кеша
  clearCache() {
    const standardKeys = cache.keys().length;
    const frequentKeys = frequentCache.keys().length;
    cache.flushAll();
    frequentCache.flushAll();
    console.log(`🧹 Кеш очищен: удалено ${standardKeys} обычных и ${frequentKeys} частых переводов`);
    return { cleared: standardKeys + frequentKeys };
  }
};