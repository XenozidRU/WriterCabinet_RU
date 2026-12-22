import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../api';
import type {
  AiPriceTier,
  AiProvider,
  AiReasoningLevel,
  AiSettingsView,
  AiUsageAll,
  AiUsageRecentRow,
  ImageModelInfo,
  LocalImagesCheckResult,
  ProviderCheckResult,
  TtsModelInfo
} from '../api';
import { ConfirmDialog, dialogError } from '../components/structure/StructureDialogs';

// Экран «Модели» (WP8, ТЗ 5.1.11; WP9 — локальные серверы): провайдер
// (облако ↔ локально), ключи, текстовая модель («Авто»/конкретная), роутер,
// поиск контекста (RAG), резервная модель, уровень рассуждений, ценовой пресет,
// журнал расхода (токены/запросы).
// Ключи хранятся локально в шифрованном виде (secrets.js, DPAPI) — в БД не попадают.
// WP9: сегмент «Локально» поддерживает Ollama и любой OpenAI-совместимый сервер
// (LM Studio, llama.cpp, Strata/RouterAI): адрес, необязательный ключ, проверка
// соединения и загрузка списка моделей.

const PROVIDERS: { id: AiProvider; label: string; hint: string }[] = [
  { id: 'openrouter', label: 'Облако', hint: 'OpenRouter: облачные модели по API-ключу' },
  { id: 'ollama', label: 'Локально', hint: 'Ollama или любой OpenAI-совместимый сервер (LM Studio, llama.cpp, Strata…)' },
  { id: 'mixed', label: 'Смешанно', hint: 'Облако с локальным резервом' }
];

const REASONING: { id: AiReasoningLevel; label: string; hint: string }[] = [
  { id: 'low', label: 'Низкий', hint: 'Быстро и дёшево: короткие ответы, простые задачи' },
  { id: 'medium', label: 'Средний', hint: 'Баланс скорости и качества (по умолчанию)' },
  { id: 'high', label: 'Высокий', hint: 'Глубокий анализ: медленнее и дороже' }
];

// WP-AB (A/B-тест ризонинга, 21.12.2026): отдельный уровень для анализа книги
// при импорте (map → слияние → проверка полноты). 'off' не предлагается —
// исключён решением: полное отключение ризонинга роняло надёжность разбора
// reduce и тихо теряло сущности. Дефолт 'low' — победитель A/B-теста.
const IMPORT_REASONING: { id: AiReasoningLevel; label: string; hint: string }[] = [
  { id: 'low', label: 'Низкий', hint: 'По умолчанию: быстро и дёшево; качество слияния оптимально (A/B-тест 21.12)' },
  { id: 'medium', label: 'Средний', hint: 'Медленнее и дороже; если низкого уровня не хватает' },
  { id: 'high', label: 'Высокий', hint: 'Глубокий анализ: самый дорогой вариант' }
];

const PRICE_TIERS: { id: AiPriceTier; label: string; hint: string }[] = [
  { id: 'budget', label: 'Дешёвые', hint: 'Пресет групп дешёвых моделей' },
  { id: 'standard', label: 'Сбалансированные', hint: 'Пресет сбалансированных моделей (по умолчанию)' },
  { id: 'premium', label: 'Премиум', hint: 'Пресет топовых моделей' }
];

const SUBSYSTEM_LABELS: Record<string, string> = {
  chat: 'ИИ-чат',
  scene_generation: 'Генерация сцены',
  style_analysis: 'Анализ стиля',
  smart_edit: 'AI-редактирование',
  context_search: 'Поиск контекста (RAG)',
  tts: 'Облачный TTS'
};

const subsystemLabel = (id: string): string => SUBSYSTEM_LABELS[id] ?? id;

// WP15: текст пробного отрывка по умолчанию (план фаза 3 §3, WP15).
const DEFAULT_SAMPLE_TEXT =
  'Это пробный отрывок озвучки. Так будет звучать ваша книга, если вы её озвучите.';

// WP12: цена image-модели из pricing — показываем в валюте, в которой её
// отдаёт API (RouterAI отдаёт цены в рублях; пересчёт не требуется).
function fmtImagePrice(pricing: Record<string, string | number | null> | null): string {
  if (!pricing || typeof pricing !== 'object') return 'цена не указана';
  const num = (v: unknown): number | null => {
    const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : Number.NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const parts: string[] = [];
  const perImage = num(pricing.image) ?? num(pricing.image_output) ?? num(pricing.per_image);
  if (perImage !== null) parts.push(`${perImage.toFixed(4)} ₽/изображение`);
  const prompt = num(pricing.prompt);
  const completion = num(pricing.completion);
  if (prompt !== null) parts.push(`${(prompt * 1_000_000).toFixed(2)} ₽/M токенов (вход)`);
  if (completion !== null) parts.push(`${(completion * 1_000_000).toFixed(2)} ₽/M токенов (выход)`);
  return parts.length > 0 ? parts.join(' · ') : 'цена не указана';
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / 1024 / 1024).toFixed(1)} МБ`;
}

function fmtDateTime(iso: string): string {
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('ru-RU');
}

// Поле «модель»: пусто = «Авто». Выпадающая панель прокручивается и имеет
// поиск (0.4.4): нативный datalist со списком из сотен моделей не прокручивался,
// и пункт «Авто» в нём отсутствовал (пустое значение — это placeholder).
function ModelField(props: {
  label: string;
  hint: string;
  value: string;
  disabled?: boolean;
  options: string[];
  placeholder?: string;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Закрытие по клику вне панели.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    if (open) searchRef.current?.focus();
    else setQuery('');
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = q ? props.options.filter((o) => o.toLowerCase().includes(q)) : props.options;

  return (
    <div className="field" ref={rootRef}>
      <span className="field__label">{props.label}</span>
      <div className="mpick">
        <input
          className="input"
          type="text"
          placeholder={props.placeholder ?? 'Авто'}
          value={props.value}
          disabled={props.disabled}
          onChange={(e) => props.onChange(e.target.value)}
        />
        <button
          type="button"
          className="mpick__caret"
          disabled={props.disabled}
          aria-label="Открыть список моделей"
          onClick={() => setOpen((v) => !v)}
        >
          ▾
        </button>
        {open && (
          <div className="mpick__panel">
            <input
              ref={searchRef}
              className="input mpick__search"
              type="text"
              placeholder="Поиск модели…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setOpen(false);
              }}
            />
            <div className="mpick__list">
              <button
                type="button"
                className={`mpick__item${props.value === '' ? ' mpick__item--active' : ''}`}
                onClick={() => {
                  props.onChange('');
                  setOpen(false);
                }}
              >
                Авто (пустое значение)
              </button>
              {filtered.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`mpick__item${props.value === m ? ' mpick__item--active' : ''}`}
                  onClick={() => {
                    props.onChange(m);
                    setOpen(false);
                  }}
                >
                  {m}
                </button>
              ))}
              {filtered.length === 0 && <span className="mpick__empty">Ничего не найдено — можно ввести вручную</span>}
            </div>
          </div>
        )}
      </div>
      <span className="field__hint">{props.hint}</span>
    </div>
  );
}

export default function ModelsScreen() {
  const [settings, setSettings] = useState<AiSettingsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Черновик конфигурации (сохраняется кнопкой «Сохранить настройки»).
  const [provider, setProvider] = useState<AiProvider>('openrouter');
  // WP-A (план импорта больших книг): облачные провайдеры по умолчанию выключены.
  const [allowCloud, setAllowCloud] = useState(false);
  const [textModel, setTextModel] = useState('');
  const [routerModel, setRouterModel] = useState('');
  const [contextModel, setContextModel] = useState('');
  const [fallbackModel, setFallbackModel] = useState('');
  const [reasoning, setReasoning] = useState<AiReasoningLevel>('medium');
  // WP-AB: уровень ризонинга анализа импорта (по умолчанию 'low').
  const [importReasoning, setImportReasoning] = useState<AiReasoningLevel>('low');
  const [priceTier, setPriceTier] = useState<AiPriceTier>('standard');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Ключ OpenRouter.
  const [keyDraft, setKeyDraft] = useState('');
  const [deleteKeyOpen, setDeleteKeyOpen] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyNotice, setKeyNotice] = useState<string | null>(null);

  // Локальный сервер (WP9): протокол (Ollama / OpenAI-совместимый), адрес, ключ.
  const [localProtocol, setLocalProtocol] = useState<'ollama' | 'openai'>('ollama');
  const [localBaseUrl, setLocalBaseUrl] = useState('');
  const [localKeyDraft, setLocalKeyDraft] = useState('');
  const [deleteLocalKeyOpen, setDeleteLocalKeyOpen] = useState(false);
  const [localKeyBusy, setLocalKeyBusy] = useState(false);
  const [localKeyError, setLocalKeyError] = useState<string | null>(null);
  const [localKeyNotice, setLocalKeyNotice] = useState<string | null>(null);

  // Адрес облачного провайдера (OpenRouter-совместимый роутер/прокси; пусто —
  // по умолчанию https://openrouter.ai/api/v1). Сохраняется вместе с настройками.
  const [cloudBaseUrl, setCloudBaseUrl] = useState('');

  // Проверка соединения с провайдером.
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkResult, setCheckResult] = useState<{ provider: AiProvider; result: ProviderCheckResult } | null>(null);

  // Список моделей провайдера (выпадающие панели ModelField).
  const [modelList, setModelList] = useState<string[]>([]);
  const [listBusy, setListBusy] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  // WP12: модель изображений (section «Модель изображений»): выбранный id,
  // загруженный список image-моделей и состояние загрузки.
  const [imageModel, setImageModelDraft] = useState('');
  const [imageModels, setImageModels] = useState<ImageModelInfo[]>([]);
  const [imgListBusy, setImgListBusy] = useState(false);
  const [imgListError, setImgListError] = useState<string | null>(null);
  const [imgListLoaded, setImgListLoaded] = useState(false);

  // Локальная генерация изображений (ComfyUI, 22.12.2026 — бэклог §11 п.3):
  // источник ('cloud' | 'local'), адрес сервера, число шагов, проверка соединения.
  const [imageSource, setImageSource] = useState<'cloud' | 'local'>('cloud');
  const [localUrl, setLocalUrl] = useState('');
  const [localSteps, setLocalSteps] = useState('4');
  const [localCheckBusy, setLocalCheckBusy] = useState(false);
  const [localCheckResult, setLocalCheckResult] = useState<LocalImagesCheckResult | null>(null);
  const [localCheckError, setLocalCheckError] = useState<string | null>(null);

  // WP15: модель озвучки и источник облачного TTS (ответ О1: источник настраиваемый).
  const [ttsModel, setTtsModelDraft] = useState('');
  const [ttsBaseUrl, setTtsBaseUrlDraft] = useState('');
  const [ttsModels, setTtsModels] = useState<TtsModelInfo[]>([]);
  const [ttsListBusy, setTtsListBusy] = useState(false);
  const [ttsListError, setTtsListError] = useState<string | null>(null);
  const [ttsListLoaded, setTtsListLoaded] = useState(false);
  const [ttsHasKey, setTtsHasKey] = useState(true);

  // WP15: пробный отрывок (синтез + предпрослушивание через <audio>).
  const [sampleText, setSampleText] = useState(DEFAULT_SAMPLE_TEXT);
  const [sampleVoice, setSampleVoice] = useState('');
  const [sampleSpeed, setSampleSpeed] = useState('1');
  const [sampleFormat, setSampleFormat] = useState('wav');
  const [sampleBusy, setSampleBusy] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [sampleUrl, setSampleUrl] = useState<string | null>(null);
  const [sampleInfo, setSampleInfo] = useState<string | null>(null);

  // Журнал расхода.
  const [usage, setUsage] = useState<AiUsageAll | null>(null);
  const [usageRecent, setUsageRecent] = useState<AiUsageRecentRow[]>([]);
  const [usageError, setUsageError] = useState<string | null>(null);

  const applySettings = useCallback((view: AiSettingsView) => {
    setSettings(view);
    setProvider(view.config.provider);
    setAllowCloud(view.config.allow_cloud ?? false);
    setLocalProtocol(view.config.provider === 'openai' ? 'openai' : 'ollama');
    setLocalBaseUrl(view.config.local_base_url ?? '');
    // Адрес облачного провайдера (OpenRouter-совместимый роутер/прокси).
    setCloudBaseUrl(view.config.cloud_base_url ?? '');
    setTextModel(view.config.text_model === 'auto' ? '' : view.config.text_model);
    setRouterModel(view.config.router_model ?? '');
    setContextModel(view.config.context_model ?? '');
    setFallbackModel(view.config.fallback_model ?? '');
    setReasoning(view.config.reasoning_level);
    setImportReasoning(view.config.import_reasoning_level ?? 'low');
    setPriceTier(view.config.price_tier);
    setImageModelDraft(view.config.image_model ?? '');
    // Локальная генерация изображений (ComfyUI).
    setImageSource(view.config.image_source === 'local' ? 'local' : 'cloud');
    setLocalUrl(view.config.image_local_url ?? '');
    setLocalSteps(String(view.config.image_local_steps ?? 4));
    // WP15: модель озвучки и адрес источника облачного TTS.
    setTtsModelDraft(view.config.tts_model ?? '');
    setTtsBaseUrlDraft(view.config.tts_base_url ?? '');
    setDirty(false);
  }, []);

  const loadUsage = useCallback(async () => {
    setUsageError(null);
    try {
      const [all, recent] = await Promise.all([api.getAiUsageAll(), api.getAiUsageRecent(50)]);
      setUsage(all);
      setUsageRecent(recent);
    } catch (e) {
      setUsageError(dialogError(e));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const view = await api.getAiSettings();
        if (cancelled) return;
        if (view) applySettings(view);
        else setLoadError('Настройки ИИ недоступны: приложение запущено вне Electron.');
      } catch (e) {
        if (!cancelled) setLoadError(dialogError(e));
      }
      await loadUsage();
    })();
    return () => {
      cancelled = true;
    };
  }, [applySettings, loadUsage]);

  const markDirty = useCallback(() => {
    setDirty(true);
    setNotice(null);
    setSaveError(null);
  }, []);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setSaveError(null);
    setNotice(null);
    try {
      const saved = await api.saveAiSettings({
        provider,
        // WP-A: явное разрешение облачных провайдеров (по умолчанию выключено).
        allow_cloud: allowCloud,
        text_model: textModel.trim() || 'auto',
        router_model: routerModel.trim() || null,
        context_model: contextModel.trim() || null,
        fallback_model: fallbackModel.trim() || null,
        reasoning_level: reasoning,
        // WP-AB: уровень ризонинга анализа импорта (дефолт 'low').
        import_reasoning_level: importReasoning,
        price_tier: priceTier,
        // WP12: модель изображений (пусто — не выбрана).
        image_model: imageModel.trim() || null,
        // Локальная генерация изображений (ComfyUI, 22.12.2026).
        image_source: imageSource,
        image_local_url: localUrl.trim() || null,
        image_local_steps: Math.min(50, Math.max(1, Math.round(Number(localSteps)) || 4)),
        // WP15: модель озвучки и источник облачного TTS (пустой адрес —
        // значение по умолчанию RouterAI; нормализация в главном процессе).
        tts_model: ttsModel.trim() || null,
        tts_base_url: ttsBaseUrl.trim() || null,
        // WP9: адрес локального сервера сохраняем только для локальных провайдеров,
        // чтобы переключение на облако не затирало сохранённый адрес.
        ...((provider === 'ollama' || provider === 'openai')
          ? { local_base_url: localBaseUrl.trim() || null }
          : {}),
        // Адрес облачного провайдера (пусто — значение по умолчанию OpenRouter).
        cloud_base_url: cloudBaseUrl.trim() || null
      });
      setSettings((s) => (s ? { ...s, config: saved } : s));
      setDirty(false);
      setNotice('Настройки сохранены');
    } catch (e) {
      setSaveError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const saveKey = async () => {
    const key = keyDraft.trim();
    if (!key || keyBusy) return;
    setKeyBusy(true);
    setKeyError(null);
    setKeyNotice(null);
    try {
      await api.setAiKey('openrouter', key);
      setKeyDraft('');
      setSettings((s) => (s ? { ...s, hasOpenRouterKey: true } : s));
      setKeyNotice('Ключ сохранён (зашифрован локально)');
    } catch (e) {
      setKeyError(dialogError(e));
    } finally {
      setKeyBusy(false);
    }
  };

  const deleteKey = async () => {
    setKeyBusy(true);
    try {
      await api.deleteAiKey();
      setSettings((s) => (s ? { ...s, hasOpenRouterKey: false } : s));
      setKeyNotice('Ключ удалён');
      setKeyError(null);
    } catch (e) {
      setKeyError(dialogError(e));
    } finally {
      setKeyBusy(false);
      setDeleteKeyOpen(false);
    }
  };

  // --- WP9: ключ локального OpenAI-совместимого сервера ---

  const saveLocalKey = async () => {
    const key = localKeyDraft.trim();
    if (!key || localKeyBusy) return;
    setLocalKeyBusy(true);
    setLocalKeyError(null);
    setLocalKeyNotice(null);
    try {
      await api.setAiKey('openai', key);
      setLocalKeyDraft('');
      setSettings((s) => (s ? { ...s, hasLocalKey: true } : s));
      setLocalKeyNotice('Ключ сохранён (зашифрован локально)');
    } catch (e) {
      setLocalKeyError(dialogError(e));
    } finally {
      setLocalKeyBusy(false);
    }
  };

  const deleteLocalKey = async () => {
    setLocalKeyBusy(true);
    try {
      await api.deleteAiKey('openai');
      setSettings((s) => (s ? { ...s, hasLocalKey: false } : s));
      setLocalKeyNotice('Ключ удалён');
      setLocalKeyError(null);
    } catch (e) {
      setLocalKeyError(dialogError(e));
    } finally {
      setLocalKeyBusy(false);
      setDeleteLocalKeyOpen(false);
    }
  };

  // WP9: черновик адреса локального сервера — чтобы можно было проверить
  // соединение и загрузить список моделей до сохранения настроек.
  const localOpts: api.AiProviderOpts | undefined =
    (provider === 'ollama' || provider === 'openai') && localBaseUrl.trim()
      ? { baseUrl: localBaseUrl.trim() }
      : undefined;

  // 0.4.3: черновик адреса облачного провайдера — та же схема, что у локального
  // сервера (WP9): проверка соединения и список моделей учитывают введённый
  // адрес ещё до нажатия «Сохранить настройки».
  const cloudOpts: api.AiProviderOpts | undefined =
    (provider !== 'ollama' && provider !== 'openai') && cloudBaseUrl.trim()
      ? { baseUrl: cloudBaseUrl.trim() }
      : undefined;

  const checkProvider = async () => {
    const target: api.AiModelsProvider =
      provider === 'ollama' ? 'ollama' : provider === 'openai' ? 'openai' : 'openrouter';
    setCheckBusy(true);
    setCheckResult(null);
    try {
      const result = await api.checkAiProvider(target, target === 'openrouter' ? cloudOpts : localOpts);
      setCheckResult({ provider: target, result });
    } catch (e) {
      setCheckResult({ provider: target, result: { ok: false, error: dialogError(e) } });
    } finally {
      setCheckBusy(false);
    }
  };

  const loadModels = async () => {
    const target: api.AiModelsProvider =
      provider === 'ollama' ? 'ollama' : provider === 'openai' ? 'openai' : 'openrouter';
    setListBusy(true);
    setListError(null);
    try {
      const list = await api.listAiModels(target, target === 'openrouter' ? cloudOpts : localOpts);
      setModelList(list);
      if (list.length === 0) {
        setListError(
          target === 'openai'
            ? 'Список пуст: проверьте адрес и ключ локального сервера.'
            : 'Список пуст: проверьте подключение и ключ (OpenRouter) или запуск Ollama.'
        );
      }
    } catch (e) {
      setListError(dialogError(e));
    } finally {
      setListBusy(false);
    }
  };

  // WP12: загрузка списка image-моделей. Клиентская фильтрация по
  // output_modalities выполняется в главном процессе (ai/images.js); цены
  // показываются в валюте ответа API (RouterAI — рубли).
  const loadImageModels = async () => {
    setImgListBusy(true);
    setImgListError(null);
    try {
      if (provider === 'ollama') {
        setImageModels([]);
        setImgListLoaded(false);
        setImgListError(
          'Ollama не отдаёт список image-моделей. Выберите облако (OpenRouter/RouterAI) или OpenAI-совместимый сервер.'
        );
        return;
      }
      if (provider === 'openai' && !localBaseUrl.trim()) {
        setImageModels([]);
        setImgListLoaded(false);
        setImgListError('Сначала укажите адрес локального сервера.');
        return;
      }
      const opts =
        provider === 'openai' ? { provider: 'openai', baseUrl: localBaseUrl.trim() } : undefined;
      const list = await api.listImageModels(opts);
      setImageModels(list);
      setImgListLoaded(true);
      if (list.length === 0) {
        setImgListError('Image-модели у этого провайдера не найдены.');
      }
    } catch (e) {
      setImgListError(dialogError(e));
    } finally {
      setImgListBusy(false);
    }
  };

  // Локальная генерация (ComfyUI, 22.12.2026): проверка соединения и список
  // установленных на сервере моделей (GGUF/clip/vae). Адрес — из черновика поля.
  const runLocalImagesCheck = async () => {
    setLocalCheckBusy(true);
    setLocalCheckError(null);
    setLocalCheckResult(null);
    try {
      const res = await api.checkLocalImages({ baseUrl: localUrl.trim() });
      setLocalCheckResult(res);
    } catch (e) {
      setLocalCheckError(dialogError(e));
    } finally {
      setLocalCheckBusy(false);
    }
  };

  // --- WP15: облачный TTS ---------------------------------------------------

  // Наличие ключа для озвучки (ключ 'tts' или ключ OpenRouter как запасной).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await api.getTtsSettings();
        if (!cancelled) setTtsHasKey(s.has_key);
      } catch {
        // секция TTS второстепенна — не роняем экран из-за неё
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Освобождение object-URL плеера при размонтировании.
  useEffect(() => {
    return () => {
      if (sampleUrl) URL.revokeObjectURL(sampleUrl);
    };
  }, [sampleUrl]);

  // WP15: загрузка списка speech-моделей. Фильтрация по output_modalities
  // выполняется в главном процессе (ai/tts.js). Черновик адреса источника
  // можно передать до сохранения настроек.
  const loadTtsModels = async () => {
    setTtsListBusy(true);
    setTtsListError(null);
    try {
      const opts = ttsBaseUrl.trim() ? { baseUrl: ttsBaseUrl.trim() } : undefined;
      const list = await api.listTtsModels(opts);
      setTtsModels(list);
      setTtsListLoaded(true);
      if (list.length === 0) {
        setTtsListError('Speech-модели у этого источника не найдены.');
      }
    } catch (e) {
      setTtsListError(dialogError(e));
    } finally {
      setTtsListBusy(false);
    }
  };

  // WP15: пробный отрывок — синтез и предпрослушивание результата.
  const runSample = async () => {
    if (sampleBusy) return;
    const voice = sampleVoice.trim();
    const input = sampleText.trim();
    if (!input) {
      setSampleError('Введите текст отрывка.');
      return;
    }
    if (!voice) {
      setSampleError(
        'Укажите голос — он зависит от модели озвучки (например, alloy или echo; точные имена — в описании модели).'
      );
      return;
    }
    setSampleBusy(true);
    setSampleError(null);
    setSampleInfo(null);
    try {
      const res = await api.synthesizeTtsSample({
        voice,
        input,
        format: sampleFormat,
        speed: Number(sampleSpeed) || 1
      });
      if (sampleUrl) URL.revokeObjectURL(sampleUrl);
      const mime =
        res.format === 'mp3' ? 'audio/mpeg' : res.format === 'wav' ? 'audio/wav' : `audio/${res.format}`;
      const blob = new Blob([res.data.slice()], { type: mime });
      setSampleUrl(URL.createObjectURL(blob));
      setSampleInfo(
        `Модель ${res.model} · голос ${res.voice} · формат ${res.format.toUpperCase()} · размер ${fmtBytes(res.bytes)}`
      );
    } catch (e) {
      setSampleError(dialogError(e));
    } finally {
      setSampleBusy(false);
    }
  };

  if (loadError) {
    return (
      <section className="screen">
        <h1>Модели</h1>
        <div className="card">
          <p className="status-err">{loadError}</p>
        </div>
      </section>
    );
  }

  if (!settings) {
    return (
      <section className="screen">
        <h1>Модели</h1>
        <p className="muted-note">Загрузка настроек ИИ…</p>
      </section>
    );
  }

  const cloudUsed = provider === 'openrouter' || provider === 'mixed';
  const localUsed = provider === 'ollama' || provider === 'openai';

  return (
    <section className="screen">
      <h1>Модели</h1>
      <p className="screen__subtitle">Настройки ИИ: провайдер, модели, рассуждения, расход</p>

      {/* --- Провайдер и ключ --- */}
      <div className="card">
        <h2>Провайдер</h2>
        <div className="seg" role="group" aria-label="Провайдер ИИ">
          {PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`seg__btn${provider === p.id ? ' seg__btn--active' : ''}`}
              title={p.hint}
              onClick={() => {
                setProvider(p.id);
                markDirty();
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
        <p className="muted-note">{PROVIDERS.find((p) => p.id === provider)?.hint}</p>

        {/* WP-A (план импорта больших книг): облачные провайдеры по умолчанию
            выключены; пока выключено, OpenRouter не используется для задач. */}
        <label className="field field--check">
          <input
            type="checkbox"
            checked={allowCloud}
            onChange={(e) => {
              setAllowCloud(e.target.checked);
              markDirty();
            }}
          />
          <span>Разрешить облачных провайдеров</span>
        </label>
        {!allowCloud && (provider === 'openrouter' || provider === 'mixed') && (
          <p className="muted-note">
            Облако выключено: задачи будут выполняться локально. Включите переключатель, чтобы разрешить
            OpenRouter, или выберите локального провайдера.
          </p>
        )}

        {/* WP9: протокол локального сервера + адрес (+ необязательный ключ). */}
        {localUsed && (
          <>
            <div className="seg" role="group" aria-label="Тип локального сервера">
              <button
                type="button"
                className={`seg__btn${localProtocol === 'ollama' ? ' seg__btn--active' : ''}`}
                onClick={() => {
                  setLocalProtocol('ollama');
                  setProvider('ollama');
                  markDirty();
                }}
              >
                Ollama
              </button>
              <button
                type="button"
                className={`seg__btn${localProtocol === 'openai' ? ' seg__btn--active' : ''}`}
                onClick={() => {
                  setLocalProtocol('openai');
                  setProvider('openai');
                  markDirty();
                }}
              >
                OpenAI-совместимый
              </button>
            </div>
            <label className="field">
              <span className="field__label">Адрес сервера</span>
              <input
                className="input"
                type="text"
                placeholder={
                  localProtocol === 'openai'
                    ? 'http://127.0.0.1:47831/v1'
                    : 'http://127.0.0.1:11434 (пусто — по умолчанию)'
                }
                value={localBaseUrl}
                autoComplete="off"
                onChange={(e) => {
                  setLocalBaseUrl(e.target.value);
                  markDirty();
                }}
              />
              <span className="field__hint">
                {localProtocol === 'openai'
                  ? 'LM Studio, llama.cpp server, Strata, RouterAI и другие OpenAI-совместимые серверы. Как правило, адрес оканчивается на /v1.'
                  : 'Необязательно: собственный адрес Ollama. Пусто — http://127.0.0.1:11434.'}
              </span>
            </label>
            {localProtocol === 'openai' && (
              <div className="models-key">
                <div className="models-key__status">
                  {settings.hasLocalKey ? (
                    <span className="status-ok">Ключ локального сервера сохранён (зашифрован, DPAPI)</span>
                  ) : (
                    <span className="muted-note">Ключ не задан — многие локальные серверы работают без ключа</span>
                  )}
                </div>
                {!settings.encryptionAvailable && (
                  <div className="banner banner--warn">
                    Шифрование системы недоступно: ключ не может быть сохранён безопасно.
                  </div>
                )}
                <div className="row">
                  <input
                    className="input models-key__input"
                    type="password"
                    placeholder="API-ключ локального сервера (необязательно)"
                    value={localKeyDraft}
                    autoComplete="off"
                    onChange={(e) => setLocalKeyDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void saveLocalKey();
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={localKeyBusy || !localKeyDraft.trim() || !settings.encryptionAvailable}
                    onClick={() => void saveLocalKey()}
                  >
                    Сохранить ключ
                  </button>
                  {settings.hasLocalKey && (
                    <button
                      type="button"
                      className="btn btn--small btn--danger"
                      disabled={localKeyBusy}
                      onClick={() => setDeleteLocalKeyOpen(true)}
                    >
                      Удалить ключ
                    </button>
                  )}
                </div>
                {localKeyError && <p className="status-err">{localKeyError}</p>}
                {localKeyNotice && !localKeyError && <p className="status-ok">{localKeyNotice}</p>}
              </div>
            )}
          </>
        )}

        {cloudUsed && (
          <>
            {/* Адрес облачного провайдера (21.12.2026): OpenRouter-совместимый
                роутер/прокси/зеркало; пусто — официальный OpenRouter. */}
            <label className="field">
              <span className="field__label">Адрес облачного провайдера</span>
              <input
                className="input"
                type="text"
                placeholder="https://openrouter.ai/api/v1 (пусто — по умолчанию)"
                value={cloudBaseUrl}
                autoComplete="off"
                onChange={(e) => {
                  setCloudBaseUrl(e.target.value);
                  markDirty();
                }}
              />
              <span className="field__hint">
                Необязательно: OpenRouter-совместимый адрес (роутер, прокси, зеркало). Пусто —
                официальный OpenRouter. «Проверить соединение» и список моделей учитывают адрес
                сразу; чтобы он действовал в чате и других задачах, нажмите «Сохранить настройки»
                внизу экрана.
              </span>
            </label>
            <div className="models-key">
            <div className="models-key__status">
              {settings.hasOpenRouterKey ? (
                <span className="status-ok">Ключ OpenRouter сохранён (зашифрован, DPAPI)</span>
              ) : (
                <span className="muted-note">Ключ OpenRouter не задан — облачные модели недоступны</span>
              )}
            </div>
            {!settings.encryptionAvailable && (
              <div className="banner banner--warn">
                Шифрование системы недоступно: ключ не может быть сохранён безопасно.
              </div>
            )}
            <div className="row">
              <input
                className="input models-key__input"
                type="password"
                placeholder="API-ключ OpenRouter"
                value={keyDraft}
                autoComplete="off"
                onChange={(e) => setKeyDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveKey();
                }}
              />
              <button
                type="button"
                className="btn btn--small"
                disabled={keyBusy || !keyDraft.trim() || !settings.encryptionAvailable}
                onClick={() => void saveKey()}
              >
                Сохранить ключ
              </button>
              {settings.hasOpenRouterKey && (
                <button
                  type="button"
                  className="btn btn--small btn--danger"
                  disabled={keyBusy}
                  onClick={() => setDeleteKeyOpen(true)}
                >
                  Удалить ключ
                </button>
              )}
            </div>
            {keyError && <p className="status-err">{keyError}</p>}
            {keyNotice && !keyError && <p className="status-ok">{keyNotice}</p>}
            </div>
          </>
        )}

        <div className="row">
          <button type="button" className="btn btn--small btn--ghost" disabled={checkBusy} onClick={() => void checkProvider()}>
            {checkBusy ? 'Проверка…' : 'Проверить соединение'}
          </button>
          {checkResult && (
            <span className={checkResult.result.ok ? 'status-ok' : 'status-err'}>
              {checkResult.result.ok
                ? `Соединение установлено${checkResult.result.version ? `: ${checkResult.result.version}` : ''}${checkResult.result.label ? ` · ${checkResult.result.label}` : ''}${typeof checkResult.result.models === 'number' ? ` · моделей: ${checkResult.result.models}` : ''}${checkResult.result.note ? ` · ${checkResult.result.note}` : ''}`
                : `Ошибка: ${checkResult.result.error}`}
            </span>
          )}
          {/* 0.4.3: проверка учла адрес из поля, но он ещё не сохранён — чат и
              остальные задачи пойдут по сохранённому (старому) адресу. */}
          {checkResult?.result.ok &&
            provider !== 'ollama' &&
            provider !== 'openai' &&
            cloudBaseUrl.trim() !== (settings?.config?.cloud_base_url ?? '') && (
              <span className="status-warn">
                Проверка учла адрес из поля, но он не сохранён: нажмите «Сохранить настройки»
                внизу экрана, иначе чат пойдёт по прежнему адресу.
              </span>
            )}
        </div>
      </div>

      {/* --- Модели --- */}
      <div className="card">
        <div className="row models-head">
          <h2>Модели</h2>
          <button type="button" className="btn btn--small btn--ghost" disabled={listBusy} onClick={() => void loadModels()}>
            {listBusy ? 'Загрузка…' : 'Обновить список моделей'}
          </button>
        </div>
        {listError && <p className="status-warn">{listError}</p>}

        <div className="models-grid">
          <ModelField
            label="Текстовая модель"
            hint={
              provider === 'openai'
                ? 'Для локального сервера модель обязательна: загрузите список и выберите модель'
                : 'Пусто — «Авто»: модель подбирается под задачу по правилам и пресету цены'
            }
            value={textModel}
            placeholder={provider === 'openai' ? 'Модель локального сервера' : undefined}
            options={modelList}
            onChange={(v) => {
              setTextModel(v);
              markDirty();
            }}
          />
          <ModelField
            label="Роутер"
            hint="Модель-классификатор для режима «Авто»; пусто — Auto"
            value={routerModel}
            options={modelList}
            onChange={(v) => {
              setRouterModel(v);
              markDirty();
            }}
          />
          <ModelField
            label="Поиск контекста (RAG)"
            hint="Модель для подбора фрагментов книги в контекст; пусто — Auto"
            value={contextModel}
            options={modelList}
            onChange={(v) => {
              setContextModel(v);
              markDirty();
            }}
          />
          <ModelField
            label="Резервная модель"
            hint="Включается при ошибке основной; пусто — Auto"
            value={fallbackModel}
            options={modelList}
            onChange={(v) => {
              setFallbackModel(v);
              markDirty();
            }}
          />
        </div>

        <div className="field">
          <span className="field__label">Уровень рассуждений</span>
          <div className="seg" role="group" aria-label="Уровень рассуждений">
            {REASONING.map((r) => (
              <button
                key={r.id}
                type="button"
                className={`seg__btn${reasoning === r.id ? ' seg__btn--active' : ''}`}
                title={r.hint}
                onClick={() => {
                  setReasoning(r.id);
                  markDirty();
                }}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span className="field__label">Уровень рассуждений для импорта</span>
          <div className="seg" role="group" aria-label="Уровень рассуждений для импорта">
            {IMPORT_REASONING.map((r) => (
              <button
                key={r.id}
                type="button"
                className={`seg__btn${importReasoning === r.id ? ' seg__btn--active' : ''}`}
                title={r.hint}
                onClick={() => {
                  setImportReasoning(r.id);
                  markDirty();
                }}
              >
                {r.label}
              </button>
            ))}
          </div>
          {/* WP-AB: отдельный от чата уровень; 'off' не предлагается — исключён
              решением по итогам A/B-теста (21.12.2026). */}
          <span className="field__hint">
            Анализ книги при импорте: разбор глав, слияние и проверка полноты.
            На чат и озвучку не влияет.
          </span>
        </div>

        <div className="field">
          <span className="field__label">Пресет цены</span>
          <div className="seg" role="group" aria-label="Пресет цены">
            {PRICE_TIERS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`seg__btn${priceTier === t.id ? ' seg__btn--active' : ''}`}
                title={t.hint}
                onClick={() => {
                  setPriceTier(t.id);
                  markDirty();
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
          <span className="field__hint">Группы моделей для режима «Авто»: дешёвые / сбалансированные / премиум</span>
        </div>

        <div className="field">
          <span className="field__label">Модель изображений</span>
          <div className="row" style={{ gap: 8 }}>
            <input
              className="input"
              type="text"
              placeholder="Не выбрана"
              value={imageModel}
              onChange={(e) => {
                setImageModelDraft(e.target.value);
                markDirty();
              }}
            />
            <button
              type="button"
              className="btn btn--small"
              disabled={imgListBusy}
              onClick={() => void loadImageModels()}
            >
              {imgListBusy ? 'Загрузка…' : 'Загрузить список'}
            </button>
          </div>
          <span className="field__hint">
            Модели, способные генерировать изображения (output_modalities содержит «image»).
            Выбор сохраняется в model_config.image_model и используется в арт-студии.
          </span>
          {imgListError && <p className="status-err">{imgListError}</p>}
          {imgListLoaded && imageModels.length > 0 && (
            <div className="imgmodel-list">
              {imageModels.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`imgmodel-row${imageModel === m.id ? ' imgmodel-row--active' : ''}`}
                  onClick={() => {
                    setImageModelDraft(m.id);
                    markDirty();
                  }}
                >
                  <span className="imgmodel-row__name" title={m.id}>
                    {m.name || m.id}
                  </span>
                  <span className="imgmodel-row__price">{fmtImagePrice(m.pricing)}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Локальная генерация изображений (ComfyUI, 22.12.2026 — бэклог §11 п.3):
            источник 'cloud' | 'local', адрес сервера, шаги, проверка соединения. */}
        <div className="field">
          <span className="field__label">Источник изображений</span>
          <div className="seg" role="group" aria-label="Источник изображений">
            <button
              type="button"
              className={`seg__btn${imageSource === 'cloud' ? ' seg__btn--active' : ''}`}
              title="Облачная генерация через OpenRouter/RouterAI (по API-ключу)"
              onClick={() => {
                setImageSource('cloud');
                markDirty();
              }}
            >
              Облако
            </button>
            <button
              type="button"
              className={`seg__btn${imageSource === 'local' ? ' seg__btn--active' : ''}`}
              title="Локальная генерация на этом компьютере через ComfyUI (бесплатно, без интернета)"
              onClick={() => {
                setImageSource('local');
                markDirty();
              }}
            >
              Локально (ComfyUI)
            </button>
          </div>
          <span className="field__hint">
            Где арт-студия генерирует изображения: через облачный API (по API-ключу) или на этом
            компьютере через ComfyUI (бесплатно, без интернета).
          </span>
        </div>

        {imageSource === 'local' && (
          <div className="field">
            <span className="field__label">Адрес сервера ComfyUI</span>
            <div className="row" style={{ gap: 8 }}>
              <input
                className="input"
                type="text"
                placeholder="http://127.0.0.1:8188"
                value={localUrl}
                onChange={(e) => {
                  setLocalUrl(e.target.value);
                  markDirty();
                }}
              />
              <button
                type="button"
                className="btn btn--small"
                disabled={localCheckBusy}
                onClick={() => void runLocalImagesCheck()}
              >
                {localCheckBusy ? 'Проверка…' : 'Проверить соединение'}
              </button>
            </div>
            <span className="field__hint">
              Сервер должен быть запущен: ярлык «ЗАПУСК_ComfyUI» в папке F:\ComfyUI. Пустое поле —
              адрес по умолчанию http://127.0.0.1:8188.
            </span>

            <div className="field" style={{ marginTop: 12 }}>
              <span className="field__label">Шаги генерации (локально)</span>
              <input
                className="input"
                type="number"
                min={1}
                max={50}
                value={localSteps}
                onChange={(e) => {
                  setLocalSteps(e.target.value);
                  markDirty();
                }}
              />
              <span className="field__hint">
                4 шага — оптимально для FLUX.1-schnell (быстро и качественно). Больше шагов —
                медленнее.
              </span>
            </div>

            <span className="field__hint">
              Модель FLUX понимает только английские описания: описание из арт-студии
              автоматически переводится на английский текстовой моделью (промпт — «Настройки → ИИ →
              Промпты», группа «Арт-студия»). Без перевода русское описание даёт вырожденные
              изображения.
            </span>

            {localCheckError && <p className="status-err">{localCheckError}</p>}
            {localCheckResult && (
              <div className="imgmodel-list">
                <p className="field__hint">
                  Сервер: {localCheckResult.baseUrl} — соединение установлено
                  {localCheckResult.version ? `, ComfyUI ${localCheckResult.version}` : ''}
                  {localCheckResult.device ? `, устройство: ${localCheckResult.device}` : ''}
                  {localCheckResult.vramTotalMb ? `, видеопамять: ${localCheckResult.vramTotalMb} МБ` : ''}.
                </p>
                {!localCheckResult.ggufInstalled && (
                  <p className="status-err">
                    На сервере не установлен кастомный узел ComfyUI-GGUF — GGUF-модели не
                    загружаются. Установите его в папку F:\ComfyUI\ComfyUI\custom_nodes\ComfyUI-GGUF
                    и перезапустите ComfyUI.
                  </p>
                )}
                {localCheckResult.ggufInstalled && localCheckResult.unets.length === 0 && (
                  <p className="status-err">
                    На сервере не найдено ни одной GGUF-модели. Положите файл .gguf в папку
                    F:\AI GGUF Models\unet и перезапустите ComfyUI.
                  </p>
                )}
                {localCheckResult.ggufInstalled && localCheckResult.unets.length > 0 && (
                  <>
                    <p className="field__hint">
                      Модели: {localCheckResult.unets.join(', ')}
                      {localCheckResult.clips.length > 0
                        ? `; текстовые кодировщики: ${localCheckResult.clips.join(', ')}`
                        : ''}
                      {localCheckResult.vaes.length > 0 ? `; VAE: ${localCheckResult.vaes.join(', ')}` : ''}.
                    </p>
                    {(localCheckResult.clips.length === 0 || localCheckResult.vaes.length === 0) && (
                      <p className="status-err">
                        Не хватает текстовых кодировщиков (clip_l, t5xxl) или VAE (ae.safetensors) —
                        проверьте папки F:\AI GGUF Models\clip и F:\AI GGUF Models\vae.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {/* WP15: облачный TTS — модель озвучки и настраиваемый источник (О1). */}
        <div className="field">
          <span className="field__label">Модель озвучки</span>
          <div className="row" style={{ gap: 8 }}>
            <input
              className="input"
              type="text"
              placeholder="Не выбрана"
              value={ttsModel}
              onChange={(e) => {
                setTtsModelDraft(e.target.value);
                markDirty();
              }}
            />
            <button
              type="button"
              className="btn btn--small"
              disabled={ttsListBusy}
              onClick={() => void loadTtsModels()}
            >
              {ttsListBusy ? 'Загрузка…' : 'Загрузить список'}
            </button>
          </div>
          <span className="field__hint">
            Модели, способные синтезировать речь (output_modalities содержит «speech» или
            «audio»). Выбор сохраняется в model_config.tts_model и используется для озвучки
            глав книги.
          </span>
          {ttsListError && <p className="status-err">{ttsListError}</p>}
          {ttsListLoaded && ttsModels.length > 0 && (
            <div className="imgmodel-list">
              {ttsModels.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`imgmodel-row${ttsModel === m.id ? ' imgmodel-row--active' : ''}`}
                  onClick={() => {
                    setTtsModelDraft(m.id);
                    markDirty();
                  }}
                >
                  <span className="imgmodel-row__name" title={m.id}>
                    {m.name || m.id}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="field">
          <span className="field__label">Источник облачного TTS</span>
          <input
            className="input"
            type="text"
            placeholder="По умолчанию: https://routerai.ru/api/v1"
            value={ttsBaseUrl}
            onChange={(e) => {
              setTtsBaseUrlDraft(e.target.value);
              markDirty();
            }}
          />
          <span className="field__hint">
            Адрес OpenAI-совместимого сервиса с поддержкой /audio/speech (например,
            https://routerai.ru/api/v1). Пусто — источник по умолчанию (RouterAI). Ключ — из секции
            «Ключ OpenRouter» выше; при необходимости можно хранить отдельный ключ ниже в разделе
            озвучки.
            {!ttsHasKey && ' Ключ не задан — синтез будет работать только после его сохранения.'}
          </span>
        </div>

        {saveError && <p className="status-err">{saveError}</p>}
        {notice && !saveError && <p className="status-ok">{notice}</p>}
        <div className="row row--end">
          <button type="button" className="btn" disabled={busy || !dirty} onClick={() => void save()}>
            {busy ? 'Сохранение…' : 'Сохранить настройки'}
          </button>
        </div>
      </div>

      {/* --- WP15: пробный отрывок озвучки --- */}
      <div className="card">
        <h2>Пробный отрывок озвучки</h2>
        <p className="placeholder-note">
          Короткая проверка голоса и источника TTS: синтез текста и прослушивание результата.
          Отрывок никуда не сохраняется — это тест озвучки перед записью глав книги.
        </p>
        <label className="field">
          <span className="field__label">Текст отрывка</span>
          <textarea
            className="input"
            rows={3}
            value={sampleText}
            onChange={(e) => setSampleText(e.target.value)}
            placeholder="Введите текст для синтеза…"
          />
        </label>
        <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <label className="field" style={{ flex: '1 1 160px' }}>
            <span className="field__label">Голос</span>
            <input
              className="input"
              type="text"
              value={sampleVoice}
              onChange={(e) => setSampleVoice(e.target.value)}
              placeholder="например, alloy"
            />
          </label>
          <label className="field" style={{ width: 110 }}>
            <span className="field__label">Скорость</span>
            <input
              className="input"
              type="number"
              min={0.25}
              max={4}
              step={0.05}
              value={sampleSpeed}
              onChange={(e) => setSampleSpeed(e.target.value)}
            />
          </label>
          <label className="field" style={{ width: 150 }}>
            <span className="field__label">Формат</span>
            <select className="input" value={sampleFormat} onChange={(e) => setSampleFormat(e.target.value)}>
              <option value="wav">WAV (мастер)</option>
              <option value="mp3">MP3 (черновой)</option>
            </select>
          </label>
          <button type="button" className="btn" disabled={sampleBusy} onClick={() => void runSample()}>
            {sampleBusy ? 'Синтез…' : 'Озвучить отрывок'}
          </button>
        </div>
        {sampleError && <p className="status-err">{sampleError}</p>}
        {sampleInfo && <p className="muted-note">{sampleInfo}</p>}
        {sampleUrl && (
          <audio controls src={sampleUrl} style={{ display: 'block', marginTop: 8, width: '100%', maxWidth: 480 }}>
            Ваш браузер не поддерживает воспроизведение аудио.
          </audio>
        )}
      </div>

      {/* --- Расход --- */}
      <div className="card">
        <div className="row models-head">
          <h2>Расход ИИ</h2>
          <button type="button" className="btn btn--small btn--ghost" onClick={() => void loadUsage()}>
            Обновить
          </button>
        </div>
        <p className="placeholder-note">
          Токены и запросы вместо кредитов: сколько потрачено на чат, генерацию сцен, анализ стиля,
          AI-редактирование и поиск контекста.
        </p>
        {usageError && <p className="status-err">{usageError}</p>}
        {usage && (
          <>
            <div className="usage-totals">
              <div className="usage-total">
                <b>{usage.requests}</b>
                <span>запросов (удачных: {usage.ok_count})</span>
              </div>
              <div className="usage-total">
                <b>{usage.prompt_tokens}</b>
                <span>входных токенов</span>
              </div>
              <div className="usage-total">
                <b>{usage.completion_tokens}</b>
                <span>выходных токенов</span>
              </div>
              <div className="usage-total">
                <b>{usage.prompt_tokens + usage.completion_tokens}</b>
                <span>всего токенов</span>
              </div>
            </div>

            {usage.byBook.length > 0 && (
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>Книга</th>
                    <th>Запросы</th>
                    <th>Токены</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.byBook.map((b) => (
                    <tr key={b.book_id}>
                      <td>{b.book_title}</td>
                      <td>{b.requests}</td>
                      <td>{b.tokens}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {usage.bySubsystem.length > 0 && (
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>Подсистема</th>
                    <th>Запросы</th>
                    <th>Токены</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.bySubsystem.map((s) => (
                    <tr key={s.subsystem}>
                      <td>{subsystemLabel(s.subsystem)}</td>
                      <td>{s.requests}</td>
                      <td>{s.tokens}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {usageRecent.length > 0 && (
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>Когда</th>
                    <th>Книга</th>
                    <th>Подсистема</th>
                    <th>Модель</th>
                    <th>Токены (вх/вых)</th>
                    <th>Итог</th>
                  </tr>
                </thead>
                <tbody>
                  {usageRecent.map((r) => (
                    <tr key={r.id}>
                      <td>{fmtDateTime(r.created_at)}</td>
                      <td>{r.book_title || '—'}</td>
                      <td>{subsystemLabel(r.subsystem)}</td>
                      <td>{r.model ?? '—'}</td>
                      <td>
                        {r.prompt_tokens ?? 0} / {r.completion_tokens ?? 0}
                      </td>
                      <td>{r.ok ? 'успех' : 'ошибка'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {usage.requests === 0 && <p className="muted-note">Запросов к ИИ ещё не было.</p>}
          </>
        )}
      </div>

      {deleteKeyOpen && (
        <ConfirmDialog
          title="Удалить ключ OpenRouter"
          message="Ключ будет удалён из локального хранилища. Облачные модели станут недоступны, пока вы не сохраните новый ключ."
          confirmLabel="Удалить ключ"
          danger
          onConfirm={deleteKey}
          onClose={() => setDeleteKeyOpen(false)}
        />
      )}

      {deleteLocalKeyOpen && (
        <ConfirmDialog
          title="Удалить ключ локального сервера"
          message="Ключ будет удалён из локального хранилища. Если сервер требует ключ, запросы перестанут проходить, пока вы не сохраните новый."
          confirmLabel="Удалить ключ"
          danger
          onConfirm={deleteLocalKey}
          onClose={() => setDeleteLocalKeyOpen(false)}
        />
      )}
    </section>
  );
}