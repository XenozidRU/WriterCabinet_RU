import { useCallback, useEffect, useState } from 'react';
import {
  checkAiProvider,
  deleteAiKey,
  getAiSettings,
  listAiModels,
  saveAiSettings,
  setAiKey,
  type AiProvider,
  type AiReasoningLevel,
  type AiSettingsView,
  type ProviderCheckResult
} from '../../api';
import Dialog from '../Dialog';

// Минимальный диалог «Подключение» (WP5, ТЗ 5.1.10). Полный экран настроек
// моделей и тарифов — задача WP8; здесь только то, что нужно для первого
// запуска: провайдер, ключ OpenRouter (safeStorage), проверка Ollama, модель
// текста и уровень «размышления».

const PROVIDER_LABELS: Record<AiProvider, string> = {
  openrouter: 'OpenRouter — облачные модели',
  ollama: 'Ollama — локальные модели',
  mixed: 'Смешанный — облако с фолбэком на локальные',
  // WP9: локальный сервер с OpenAI-совместимым API (LM Studio, llama.cpp, Strata…).
  openai: 'Локальный сервер — OpenAI-совместимый API'
};

const REASONING_LABELS: Record<AiReasoningLevel, string> = {
  low: 'Низкий',
  medium: 'Средний',
  high: 'Высокий'
};

interface ConnectionDialogProps {
  onClose: () => void;
  /** Вызывается после успешного сохранения настроек. */
  onSaved?: () => void;
}

export default function ConnectionDialog({ onClose, onSaved }: ConnectionDialogProps) {
  const [settings, setSettings] = useState<AiSettingsView | null>(null);
  const [provider, setProvider] = useState<AiProvider>('openrouter');
  const [textModel, setTextModel] = useState('');
  const [reasoning, setReasoning] = useState<AiReasoningLevel>('medium');

  const [keyInput, setKeyInput] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);

  const [checkResult, setCheckResult] = useState<ProviderCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const loadModels = useCallback(async (prov: AiProvider) => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      const list = await listAiModels(prov === 'ollama' ? 'ollama' : prov === 'openai' ? 'openai' : 'openrouter');
      setModels(list);
    } catch (e) {
      setModels([]);
      setModelsError(e instanceof Error ? e.message : String(e));
    } finally {
      setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const st = await getAiSettings();
        if (cancelled || !st) return;
        setSettings(st);
        setProvider(st.config.provider);
        setTextModel(st.config.text_model || '');
        setReasoning(st.config.reasoning_level);
        void loadModels(st.config.provider);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadModels]);

  const saveKey = async () => {
    setError(null);
    try {
      await setAiKey('openrouter', keyInput.trim());
      setKeyInput('');
      const st = await getAiSettings();
      setSettings(st);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const removeKey = async () => {
    setError(null);
    try {
      await deleteAiKey();
      const st = await getAiSettings();
      setSettings(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const runCheck = async () => {
    setChecking(true);
    setCheckResult(null);
    setError(null);
    try {
      const res = await checkAiProvider(provider === 'ollama' ? 'ollama' : provider === 'openai' ? 'openai' : 'openrouter');
      setCheckResult(res);
    } catch (e) {
      setCheckResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setChecking(false);
    }
  };

  const save = async () => {
    setError(null);
    try {
      const cfg = await saveAiSettings({
        provider,
        text_model: textModel.trim(),
        reasoning_level: reasoning
      });
      setSettings((prev) => (prev ? { ...prev, config: cfg } : prev));
      onSaved?.();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const modelsProvider: 'openrouter' | 'ollama' | 'openai' =
    provider === 'ollama' ? 'ollama' : provider === 'openai' ? 'openai' : 'openrouter';

  return (
    <Dialog title="Подключение к ИИ" onClose={onClose}>
      <div className="conn">
        <label className="field">
          <span className="field__label">Провайдер</span>
          <select
            className="input"
            value={provider}
            onChange={(e) => {
              const p = e.target.value as AiProvider;
              setProvider(p);
              setCheckResult(null);
              void loadModels(p);
            }}
          >
            {(Object.keys(PROVIDER_LABELS) as AiProvider[]).map((p) => (
              <option key={p} value={p}>
                {PROVIDER_LABELS[p]}
              </option>
            ))}
          </select>
        </label>

        {settings && !settings.encryptionAvailable && (
          <div className="banner banner--warn">
            Шифрование ключей недоступно в этой системе — ключ OpenRouter не будет сохранён.
          </div>
        )}

        {(provider === 'openrouter' || provider === 'mixed') ? (
          <div className="conn__section">
            <div className="row row--between">
              <strong>Ключ OpenRouter</strong>
              {settings?.hasOpenRouterKey ? (
                <span className="badge badge--small">ключ задан</span>
              ) : (
                <span className="badge badge--small">ключ не задан</span>
              )}
            </div>
            <div className="row">
              <input
                className="input conn__key-input"
                type="password"
                placeholder={settings?.hasOpenRouterKey ? 'Введите новый ключ (заменит текущий)' : 'sk-or-v1-…'}
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                disabled={!settings?.encryptionAvailable}
              />
              <button
                type="button"
                className="btn btn--small btn--accent"
                onClick={() => void saveKey()}
                disabled={!keyInput.trim() || !settings?.encryptionAvailable}
              >
                Сохранить ключ
              </button>
              {settings?.hasOpenRouterKey && (
                <button type="button" className="btn btn--small btn--danger-ghost" onClick={() => void removeKey()}>
                  Удалить
                </button>
              )}
            </div>
            <p className="field__hint">
              Ключ хранится в зашифрованном виде (Windows DPAPI), а не в базе данных книги.
            </p>
          </div>
        ) : (
          <p className="field__hint">
            Ключи провайдеров задаются на вкладке «Модели» (экран настроек ИИ). Ollama и большинство локальных
            серверов работают без ключа.
          </p>
        )}

        <div className="conn__section">
          <div className="row row--between">
            <strong>Модель текста</strong>
            <button
              type="button"
              className="btn btn--small btn--ghost"
              onClick={() => void loadModels(modelsProvider)}
              disabled={modelsLoading}
            >
              {modelsLoading ? 'Загрузка…' : 'Обновить список'}
            </button>
          </div>
          <select className="input" value={textModel} onChange={(e) => setTextModel(e.target.value)}>
            {textModel && !models.includes(textModel) && <option value={textModel}>{textModel} (текущая)</option>}
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          {modelsError && <p className="status-err">Не удалось загрузить список: {modelsError}</p>}
          {modelsProvider === 'openrouter' && (
            <p className="field__hint">
              Список облачных моделей требует ключ OpenRouter. Для Ollama и локального сервера список берётся с
              соответствующего адреса.
            </p>
          )}
          {modelsProvider === 'openai' && (
            <p className="field__hint">
              Для локального сервера модель обязательна — выберите её из списка. Адрес и ключ задаются на вкладке
              «Модели».
            </p>
          )}
        </div>

        <label className="field">
          <span className="field__label">Уровень «размышления» модели</span>
          <select
            className="input"
            value={reasoning}
            onChange={(e) => setReasoning(e.target.value as AiReasoningLevel)}
          >
            {(Object.keys(REASONING_LABELS) as AiReasoningLevel[]).map((r) => (
              <option key={r} value={r}>
                {REASONING_LABELS[r]}
              </option>
            ))}
          </select>
          <span className="field__hint">
            Влияет на модели, поддерживающие «размышление» (reasoning). Не все модели его понимают.
          </span>
        </label>

        <div className="conn__section">
          <button type="button" className="btn btn--small" onClick={() => void runCheck()} disabled={checking}>
            {checking ? 'Проверяем…' : 'Проверить соединение'}
          </button>
          {checkResult &&
            (checkResult.ok ? (
              <p className="conn__check conn__check--ok">
                Соединение установлено
                {checkResult.version ? ` (Ollama ${checkResult.version})` : ''}
                {checkResult.label ? ` — ${checkResult.label}` : ''}
              </p>
            ) : (
              <p className="status-err">{checkResult.error}</p>
            ))}
        </div>

        {error && <p className="status-err">{error}</p>}
        {saved && <p className="conn__check conn__check--ok">Ключ сохранён (зашифрован).</p>}

        <div className="row row--end">
          <button type="button" className="btn" onClick={onClose}>
            Закрыть
          </button>
          <button type="button" className="btn btn--accent" onClick={() => void save()}>
            Сохранить настройки
          </button>
        </div>
      </div>
    </Dialog>
  );
}