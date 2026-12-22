import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  cancelImageGeneration,
  deleteBookAsset,
  generateStudioImage,
  getBookCoverInfo,
  getImagePresets,
  getTree,
  getWorld,
  isElectron,
  listBookAssets,
  listCharacters,
  listLibrary,
  readImage,
  resetBookCoverAsset,
  setBookCoverAsset,
  setSeriesCoverAsset,
  setCharacterPortraitAsset,
  setWorldElementImage,
  uploadBookAsset,
  onImageDone,
  onImageError,
  onImageProgress,
  type BookView,
  type CharacterView,
  type ImageAssetView,
  type ImageGenerateResult,
  type ImageStylePreset,
  type LibraryData,
  type SceneLeaf,
  type WorldElementView
} from '../api';
import Dialog from '../components/Dialog';
import { ConfirmDialog, dialogError } from '../components/structure/StructureDialogs';

// WP12: экран «Арт-студия» (ТЗ 5.2, план фаза 2 §3).
// Выбор книги, источник описания (своё/по сцене), пропорции, стилевые пресеты,
// персонажи-референсы, генерация с прогрессом и отменой, предпросмотр и
// применение результата (обложка/портрет/элемент мира), блок «Текущая
// обложка» и галерея ассетов книги.

type KindFilter = 'all' | 'cover' | 'portrait' | 'illustration';

const KIND_TABS: { id: KindFilter; label: string }[] = [
  { id: 'all', label: 'Все' },
  { id: 'cover', label: 'Обложки' },
  { id: 'portrait', label: 'Портреты' },
  { id: 'illustration', label: 'Иллюстрации' }
];

const KIND_LABELS: Record<string, string> = {
  cover: 'Обложка',
  portrait: 'Портрет',
  illustration: 'Иллюстрация'
};

/** Сцена в плоском списке (для выбора «По сцене»). */
interface SceneOption {
  scene: SceneLeaf;
  chapterTitle: string;
  actName: string;
}

interface StudioScreenProps {
  /** Книга, открытая до перехода на экран (предвыбор в списке). */
  initialBookId?: number | null;
  /** Переход на экран «Модели» (выбор модели изображений). */
  onOpenModels?: () => void;
  /** WP13: встроенный режим — без заголовка экрана и баннера (режим «Обложки»). */
  embedded?: boolean;
  /** WP13: счётчик изменений библиотеки — при росте студия перезагружает список книг. */
  libraryVersion?: number;
}

function fmtDate(s: string): string {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export default function StudioScreen({
  initialBookId = null,
  onOpenModels,
  embedded = false,
  libraryVersion
}: StudioScreenProps) {
  // --- Библиотека и выбор книги ---
  const [library, setLibrary] = useState<LibraryData | null>(null);
  const [bookId, setBookId] = useState<number | null>(initialBookId);

  // --- Параметры генерации ---
  const [sourceMode, setSourceMode] = useState<'custom' | 'scene'>('custom');
  const [description, setDescription] = useState('');
  const [sceneId, setSceneId] = useState<number | null>(null);
  const [improve, setImprove] = useState(false);
  const [ratio, setRatio] = useState('1:1');
  const [styleId, setStyleId] = useState('none');
  const [presets, setPresets] = useState<ImageStylePreset[]>([]);
  const [ratios, setRatios] = useState<string[]>(['1:1', '3:2', '2:3']);
  const [imageModel, setImageModel] = useState<string | null>(null);
  // Локальная генерация (ComfyUI, 22.12.2026): источник изображений для подписи.
  const [imageSource, setImageSource] = useState<'cloud' | 'local'>('cloud');
  const [charIds, setCharIds] = useState<number[]>([]);

  // --- Данные книги ---
  const [characters, setCharacters] = useState<CharacterView[]>([]);
  const [portraits, setPortraits] = useState<Record<number, string | null>>({});
  const [sceneOptions, setSceneOptions] = useState<SceneOption[]>([]);
  const [worldElements, setWorldElements] = useState<WorldElementView[]>([]);

  // --- Обложка и галерея ---
  const [cover, setCover] = useState<{ coverImageId: number | null; dataUrl: string | null } | null>(null);
  const [assets, setAssets] = useState<ImageAssetView[]>([]);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');

  // --- Процесс генерации ---
  const [result, setResult] = useState<ImageGenerateResult | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [progressText, setProgressText] = useState('');
  const autoCoverRef = useRef(false); // «Создать обложку»: по завершении — установить обложкой
  const requestIdRef = useRef<string | null>(null);
  const bookIdRef = useRef<number | null>(bookId);
  const descRef = useRef<HTMLTextAreaElement | null>(null);

  // --- Диалоги и сообщения ---
  const [confirmResetCover, setConfirmResetCover] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ImageAssetView | null>(null);
  const [applyDialog, setApplyDialog] = useState<{ asset: ImageAssetView; mode: 'portrait' | 'world' } | null>(null);
  const [applyTargetId, setApplyTargetId] = useState('');
  // WP13: диалог выбора серии для изображения (когда у книги нет серии).
  const [seriesPick, setSeriesPick] = useState<{ assetId: number } | null>(null);
  const [seriesPickTarget, setSeriesPickTarget] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const generating = requestId !== null;

  useEffect(() => {
    requestIdRef.current = requestId;
  }, [requestId]);

  useEffect(() => {
    bookIdRef.current = bookId;
  }, [bookId]);

  // --- Загрузка данных ---

  const refreshLibrary = useCallback(async () => {
    try {
      setLibrary(await listLibrary());
    } catch {
      setLibrary(null);
    }
  }, []);

  const refreshCover = useCallback(async (bid: number) => {
    try {
      const info = await getBookCoverInfo(bid);
      setCover({ coverImageId: info.coverImageId, dataUrl: info.dataUrl });
    } catch {
      setCover(null);
    }
  }, []);

  const refreshAssets = useCallback(async (bid: number) => {
    try {
      setAssets(await listBookAssets(bid, null));
    } catch {
      setAssets([]);
    }
  }, []);

  // Начальная загрузка: библиотека, пресеты стилей и пропорции.
  useEffect(() => {
    if (!isElectron) return;
    void refreshLibrary();
    getImagePresets()
      .then((p) => {
        setPresets(p.presets ?? []);
        if (Array.isArray(p.ratios) && p.ratios.length > 0) setRatios(p.ratios);
        setImageModel(p.imageModel ?? null);
        setImageSource(p.imageSource === 'local' ? 'local' : 'cloud');
      })
      .catch(() => undefined);
  }, [refreshLibrary]);

  // WP13: перезагрузка списка книг при изменении счётчика библиотеки
  // (в режиме «Обложки» серии и книги могут создаваться рядом со студией).
  const libVersionRef = useRef(libraryVersion ?? null);
  useEffect(() => {
    if (libraryVersion == null) return;
    if (libVersionRef.current === libraryVersion) return;
    libVersionRef.current = libraryVersion;
    void refreshLibrary();
  }, [libraryVersion, refreshLibrary]);

  // Смена книги: персонажи, сцены, элементы мира, обложка, галерея.
  useEffect(() => {
    if (!isElectron) return;
    if (bookId == null) {
      setCharacters([]);
      setSceneOptions([]);
      setWorldElements([]);
      setCover(null);
      setAssets([]);
      setResult(null);
      setCharIds([]);
      setSceneId(null);
      return;
    }
    let alive = true;
    void (async () => {
      const [chars, tree, world] = await Promise.all([
        listCharacters(bookId).catch(() => [] as CharacterView[]),
        getTree(bookId).catch(() => null),
        getWorld(bookId).catch(() => null)
      ]);
      if (!alive) return;
      setCharacters(chars);
      // Сцены: распрямляем дерево (сюжетная линия → акт → глава → сцена).
      const opts: SceneOption[] = [];
      for (const pl of tree?.plotlines ?? []) {
        for (const act of pl.acts ?? []) {
          for (const ch of act.chapters ?? []) {
            for (const sc of ch.scenes ?? []) {
              opts.push({ scene: sc, chapterTitle: ch.title, actName: act.name });
            }
          }
        }
      }
      setSceneOptions(opts);
      setWorldElements(world?.elements ?? []);
      void refreshCover(bookId);
      void refreshAssets(bookId);
    })();
    return () => {
      alive = false;
    };
  }, [bookId, refreshCover, refreshAssets]);

  // Портреты персонажей (для чипов-референсов).
  useEffect(() => {
    if (!isElectron || characters.length === 0) return;
    let alive = true;
    void (async () => {
      for (const ch of characters) {
        const pid = ch.portrait_image_id;
        if (pid == null) continue;
        let url: string | null = null;
        try {
          url = await readImage(pid);
        } catch {
          url = null;
        }
        if (alive) setPortraits((prev) => ({ ...prev, [pid]: url }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [characters]);

  // События генерации (прогресс/результат/ошибка) — по requestId.
  useEffect(() => {
    if (!isElectron) return;
    const offProgress = onImageProgress((p) => {
      if (p.requestId !== requestIdRef.current) return;
      setProgressText(p.text || p.phase || 'Идёт генерация…');
    });
    const offDone = onImageDone((p) => {
      if (p.requestId !== requestIdRef.current) return;
      setRequestId(null);
      setResult(p.asset);
      setError(null);
      const bid = bookIdRef.current;
      void (async () => {
        if (autoCoverRef.current && bid != null) {
          autoCoverRef.current = false;
          try {
            await setBookCoverAsset({ bookId: bid, assetId: p.asset.imageId });
            setNotice('Изображение готово и установлено как обложка книги');
          } catch (e) {
            setError(dialogError(e));
          }
        } else {
          setNotice('Изображение готово');
        }
        if (bid != null) {
          await refreshCover(bid);
          await refreshAssets(bid);
        }
      })();
    });
    const offError = onImageError((p) => {
      if (p.requestId !== requestIdRef.current) return;
      setRequestId(null);
      autoCoverRef.current = false;
      if (p.stopped) setNotice('Генерация отменена');
      else setError(p.error);
    });
    return () => {
      offProgress?.();
      offDone?.();
      offError?.();
    };
  }, [refreshCover, refreshAssets]);

  // --- Производные списки ---

  // Книги, сгруппированные по сериям («Без серии» — в конце).
  const booksBySeries = useMemo(() => {
    if (!library) return [] as [string, BookView[]][];
    const map = new Map<string, BookView[]>();
    for (const b of library.books) {
      const key = b.series_name ?? '';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(b);
    }
    return [...map.entries()].sort((a, b) => {
      if (a[0] === '') return 1;
      if (b[0] === '') return -1;
      return a[0].localeCompare(b[0], 'ru');
    });
  }, [library]);

  const visibleAssets = useMemo(
    () => (kindFilter === 'all' ? assets : assets.filter((a) => a.kind === kindFilter)),
    [assets, kindFilter]
  );

  // --- Действия ---

  const startGeneration = async (kind: 'illustration' | 'cover') => {
    if (bookId == null || generating) return;
    setError(null);
    setNotice(null);
    setResult(null);
    autoCoverRef.current = kind === 'cover';
    try {
      const res = await generateStudioImage({
        bookId,
        sourceMode,
        description: description.trim(),
        sceneId,
        improve,
        ratio,
        stylePreset: styleId,
        kind,
        characterIds: charIds
      });
      setRequestId(res.requestId);
      setProgressText('Генерирую изображение…');
    } catch (e) {
      autoCoverRef.current = false;
      setError(dialogError(e));
    }
  };

  const cancelNow = async () => {
    if (requestId == null) return;
    try {
      await cancelImageGeneration(requestId);
    } catch {
      // Ошибка всё равно придёт событием images:error.
    }
  };

  const toggleChar = (id: number) => {
    setCharIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  // «Заменить» в блоке «Текущая обложка»: к форме генерации.
  const goToForm = () => {
    setSourceMode('custom');
    descRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    descRef.current?.focus();
  };

  const openApply = (asset: ImageAssetView, mode: 'portrait' | 'world') => {
    setApplyDialog({ asset, mode });
    setApplyTargetId('');
    setError(null);
  };

  const makeCover = async (assetId: number) => {
    if (bookId == null) return;
    setBusy(true);
    setError(null);
    try {
      await setBookCoverAsset({ bookId, assetId });
      await refreshCover(bookId);
      await refreshAssets(bookId);
      setNotice('Изображение установлено как обложка книги');
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  // --- WP13: обложки серий ---

  const selectedBook = useMemo(
    () => (library && bookId != null ? library.books.find((b) => b.id === bookId) ?? null : null),
    [library, bookId]
  );
  const bookSeries = useMemo(
    () =>
      selectedBook?.series_id != null && library
        ? library.series.find((s) => s.id === selectedBook.series_id) ?? null
        : null,
    [selectedBook, library]
  );

  const applySeriesCover = async (seriesId: number, assetId: number, seriesName: string) => {
    setBusy(true);
    setError(null);
    try {
      await setSeriesCoverAsset({ seriesId, assetId });
      await refreshLibrary();
      setNotice(`Изображение установлено как обложка серии «${seriesName}»`);
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  // «Сделать обложкой серии»: у книги есть серия — применяем сразу,
  // иначе открываем диалог выбора серии.
  const makeSeriesCover = (assetId: number) => {
    if (bookSeries) {
      void applySeriesCover(bookSeries.id, assetId, bookSeries.name);
    } else {
      setSeriesPick({ assetId });
      setSeriesPickTarget('');
      setError(null);
    }
  };

  const confirmSeriesPick = () => {
    if (!seriesPick) return;
    const sid = Number(seriesPickTarget);
    if (!sid) {
      setError('Выберите серию');
      return;
    }
    const s = library?.series.find((x) => x.id === sid);
    if (!s) {
      setError('Серия не найдена');
      return;
    }
    const assetId = seriesPick.assetId;
    setSeriesPick(null);
    void applySeriesCover(sid, assetId, s.name);
  };

  const confirmApply = async () => {
    if (!applyDialog) return;
    const targetId = Number(applyTargetId);
    if (!targetId) {
      setError('Выберите получателя');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (applyDialog.mode === 'portrait') {
        await setCharacterPortraitAsset({ characterId: targetId, assetId: applyDialog.asset.id });
        setCharacters((prev) =>
          prev.map((c) => (c.id === targetId ? { ...c, portrait_image_id: applyDialog.asset.id } : c))
        );
        setPortraits((prev) => ({ ...prev, [targetId]: applyDialog.asset.dataUrl }));
        setNotice('Портрет персонажа обновлён');
      } else {
        await setWorldElementImage({ elementId: targetId, assetId: applyDialog.asset.id });
        setNotice('Изображение элемента мира обновлено');
      }
      setApplyDialog(null);
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const doResetCover = async () => {
    if (bookId == null) throw new Error('Книга не выбрана');
    await resetBookCoverAsset(bookId);
    await refreshCover(bookId);
    setNotice('Обложка сброшена (файл остался в assets)');
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    await deleteBookAsset(deleteTarget.id);
    if (bookId != null) {
      await refreshCover(bookId);
      await refreshAssets(bookId);
    }
    setNotice('Изображение удалено');
    setDeleteTarget(null);
  };

  const uploadAsset = async () => {
    if (bookId == null) return;
    setBusy(true);
    setError(null);
    try {
      const res = await uploadBookAsset({ bookId, kind: 'illustration' });
      if (res) {
        await refreshAssets(bookId);
        setNotice('Файл добавлен в галерею');
      }
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  // --- Разметка ---

  const body = (
    <>
      {!isElectron && !embedded && (
        <div className="banner banner--warn">
          Запуск без оболочки Electron: доступ к системе и БД недоступен.
          Выполните <code>npm run dev</code> или <code>npm run start</code>.
        </div>
      )}

      {error && <p className="status-err">Ошибка: {error}</p>}
      {notice && <p className="status-ok">{notice}</p>}

      <div className="studio-grid">
        <div className="studio-col">
          {/* Книга */}
          <div className="card">
            <h2>Книга</h2>
            <label className="field">
              <span className="field__label">Книга</span>
              <select
                className="input"
                value={bookId ?? ''}
                disabled={!isElectron}
                onChange={(e) => {
                  setBookId(e.target.value ? Number(e.target.value) : null);
                  setResult(null);
                  setNotice(null);
                  setError(null);
                }}
              >
                <option value="">— Выберите книгу —</option>
                {booksBySeries.map(([seriesName, books]) => (
                  <optgroup key={seriesName === '' ? 'noseries' : seriesName} label={seriesName === '' ? 'Без серии' : seriesName}>
                    {books.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            {imageSource === 'local' ? (
              <p className="field__hint">
                Локальная генерация (ComfyUI): описание автоматически переводится на английский —
                модель FLUX понимает только его.{' '}
                {onOpenModels && (
                  <button type="button" className="btn btn--small btn--ghost" onClick={onOpenModels}>
                    (настройки на экране «Модели»)
                  </button>
                )}
              </p>
            ) : (
              imageModel && (
                <p className="field__hint">
                  Модель изображений: {imageModel}{' '}
                  {onOpenModels && (
                    <button type="button" className="btn btn--small btn--ghost" onClick={onOpenModels}>
                      (изменить на экране «Модели»)
                    </button>
                  )}
                </p>
              )
            )}
          </div>

          {/* Текущая обложка */}
          {bookId != null && (
            <div className="card">
              <h2>Текущая обложка</h2>
              {cover?.dataUrl ? (
                <div className="studio-cover-row">
                  <img className="studio-cover-thumb" src={cover.dataUrl} alt="Обложка книги" />
                  <div className="row">
                    <button type="button" className="btn btn--small" disabled={busy} onClick={goToForm}>
                      Заменить
                    </button>
                    <button
                      type="button"
                      className="btn btn--small btn--danger-ghost"
                      disabled={busy}
                      onClick={() => setConfirmResetCover(true)}
                    >
                      Сбросить
                    </button>
                  </div>
                </div>
              ) : (
                <p className="placeholder-note">
                  Обложка не выбрана. Сгенерируйте её кнопкой «Создать обложку» или загрузите файл в галерее.
                </p>
              )}
            </div>
          )}

          {/* Описание */}
          <div className="card">
            <h2>Описание</h2>
            <div className="seg" role="group" aria-label="Источник описания">
              <button
                type="button"
                className={`seg__btn${sourceMode === 'custom' ? ' seg__btn--active' : ''}`}
                onClick={() => setSourceMode('custom')}
              >
                Своё описание
              </button>
              <button
                type="button"
                className={`seg__btn${sourceMode === 'scene' ? ' seg__btn--active' : ''}`}
                onClick={() => setSourceMode('scene')}
              >
                По сцене
              </button>
            </div>
            {sourceMode === 'custom' ? (
              <label className="field">
                <span className="field__label">Описание изображения</span>
                <textarea
                  ref={descRef}
                  className="input studio-desc"
                  rows={5}
                  value={description}
                  disabled={!isElectron}
                  placeholder="Опишите, что изобразить: сюжет, настроение, детали…"
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>
            ) : (
              <>
                <label className="field">
                  <span className="field__label">Сцена</span>
                  <select
                    className="input"
                    value={sceneId ?? ''}
                    disabled={!isElectron}
                    onChange={(e) => setSceneId(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">— Выберите сцену —</option>
                    {sceneOptions.map((o) => (
                      <option key={o.scene.id} value={o.scene.id}>
                        {o.chapterTitle} → {o.scene.title}
                      </option>
                    ))}
                  </select>
                  {sceneOptions.length === 0 && (
                    <span className="field__hint">В книге пока нет сцен — заполните структуру книги.</span>
                  )}
                </label>
                <label className="field field--check">
                  <input
                    type="checkbox"
                    checked={improve}
                    disabled={!isElectron}
                    onChange={(e) => setImprove(e.target.checked)}
                  />
                  <span>Улучшить описание текстовой моделью перед генерацией</span>
                </label>
              </>
            )}
          </div>

          {/* Формат и стиль */}
          <div className="card">
            <h2>Формат и стиль</h2>
            <div className="seg" role="group" aria-label="Пропорции">
              {ratios.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`seg__btn${ratio === r ? ' seg__btn--active' : ''}`}
                  onClick={() => setRatio(r)}
                >
                  {r}
                </button>
              ))}
            </div>
            <p className="field__hint" style={{ marginTop: 10 }}>
              Стиль (суффикс к промпту; «Без стиля» — без суффикса):
            </p>
            <div className="studio-style-chips">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`studio-chip${styleId === p.id ? ' studio-chip--active' : ''}`}
                  onClick={() => setStyleId(p.id)}
                >
                  {p.label}
                </button>
              ))}
              {presets.length === 0 && <span className="placeholder-note">Пресеты не загружены.</span>}
            </div>
          </div>

          {/* Персонажи */}
          {characters.length > 0 && (
            <div className="card">
              <h2>Персонажи</h2>
              <p className="field__hint">
                Отмеченные персонажи учитываются в промпте. Если модель поддерживает входные изображения,
                её портрет прикладывается как референс; иначе — текст описания.
              </p>
              <div className="studio-style-chips">
                {characters.map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    className={`studio-chip${charIds.includes(ch.id) ? ' studio-chip--active' : ''}`}
                    onClick={() => toggleChar(ch.id)}
                  >
                    {portraits[ch.id] ? <img className="studio-chip__img" src={portraits[ch.id]!} alt="" /> : null}
                    <span>{ch.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Генерация */}
          <div className="card">
            {generating ? (
              <div className="row row--between">
                <span className="studio-progress">{progressText}</span>
                <button type="button" className="btn btn--danger-ghost" onClick={() => void cancelNow()}>
                  Отменить
                </button>
              </div>
            ) : (
              <div className="row">
                <button
                  type="button"
                  className="btn"
                  disabled={bookId == null || !isElectron}
                  onClick={() => void startGeneration('illustration')}
                >
                  Сгенерировать
                </button>
                <button
                  type="button"
                  className="btn btn--accent"
                  disabled={bookId == null || !isElectron}
                  onClick={() => void startGeneration('cover')}
                >
                  Создать обложку
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="studio-col">
          {/* Предпросмотр результата */}
          <div className="card">
            <h2>Результат</h2>
            {result ? (
              <>
                <img className="studio-preview" src={result.dataUrl} alt="Сгенерированное изображение" />
                <p className="field__hint">
                  Файл: {result.path} · модель {result.model} · путь API {result.apiPath}
                </p>
                <div className="row studio-result-actions">
                  <button type="button" className="btn btn--small" disabled={busy} onClick={() => void makeCover(result.imageId)}>
                    Сделать обложкой книги
                  </button>
                  {/* WP13: применение изображения как обложки серии. */}
                  <button type="button" className="btn btn--small" disabled={busy} onClick={() => makeSeriesCover(result.imageId)}>
                    Сделать обложкой серии
                  </button>
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={busy || characters.length === 0}
                    onClick={() => openApply(resultToAsset(result), 'portrait')}
                  >
                    Портрет персонажа
                  </button>
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={busy || worldElements.length === 0}
                    onClick={() => openApply(resultToAsset(result), 'world')}
                  >
                    Изображение элемента мира
                  </button>
                </div>
              </>
            ) : (
              <p className="placeholder-note">
                Здесь появится изображение. Выберите книгу, опишите сцену и нажмите «Сгенерировать»
                или «Создать обложку».
              </p>
            )}
          </div>

          {/* Галерея ассетов книги */}
          <div className="card">
            <div className="row row--between">
              <h2>Галерея книги</h2>
              <button
                type="button"
                className="btn btn--small"
                disabled={bookId == null || busy || !isElectron}
                onClick={() => void uploadAsset()}
              >
                Загрузить файл
              </button>
            </div>
            {bookId == null ? (
              <p className="placeholder-note">Выберите книгу, чтобы увидеть галерею её изображений.</p>
            ) : (
              <>
                <div className="seg studio-gallery-filter" role="group" aria-label="Фильтр галереи">
                  {KIND_TABS.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`seg__btn${kindFilter === t.id ? ' seg__btn--active' : ''}`}
                      onClick={() => setKindFilter(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                {visibleAssets.length === 0 ? (
                  <p className="placeholder-note">
                    Нет изображений. Сгенерируйте их в студии или загрузите свой файл.
                  </p>
                ) : (
                  <div className="studio-gallery">
                    {visibleAssets.map((a) => (
                      <div className="studio-gallery-card" key={a.id}>
                        {a.dataUrl ? (
                          <img className="studio-gallery-card__img" src={a.dataUrl} alt={a.prompt || KIND_LABELS[a.kind] || 'Изображение'} />
                        ) : (
                          <div className="studio-gallery-card__img studio-gallery-card__img--empty">нет превью</div>
                        )}
                        <div className="studio-gallery-card__meta">
                          <span className="badge badge--small">{KIND_LABELS[a.kind] ?? a.kind}</span>
                          {a.ratio && <span className="badge badge--small">{a.ratio}</span>}
                          <span className="studio-gallery-card__date">{fmtDate(a.created_at)}</span>
                        </div>
                        <div className="row studio-gallery-card__actions">
                          <button type="button" className="btn btn--small" disabled={busy} onClick={() => void makeCover(a.id)}>
                            Обложкой
                          </button>
                          {/* WP13: обложка серии из галереи. */}
                          <button type="button" className="btn btn--small" disabled={busy} onClick={() => makeSeriesCover(a.id)}>
                            Обложкой серии
                          </button>
                          <button
                            type="button"
                            className="btn btn--small"
                            disabled={busy || characters.length === 0}
                            onClick={() => openApply(a, 'portrait')}
                          >
                            Портретом
                          </button>
                          <button
                            type="button"
                            className="btn btn--small btn--danger-ghost"
                            disabled={busy}
                            onClick={() => setDeleteTarget(a)}
                          >
                            Удалить
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Диалог: сброс обложки */}
      {confirmResetCover && (
        <ConfirmDialog
          title="Сбросить обложку?"
          message="Обложка книги будет сброшена (cover_image_id = NULL). Файл изображения останется в папке assets."
          confirmLabel="Сбросить"
          danger
          onConfirm={doResetCover}
          onClose={() => setConfirmResetCover(false)}
        />
      )}

      {/* Диалог: удаление ассета */}
      {deleteTarget && (
        <ConfirmDialog
          title="Удалить изображение?"
          message={
            <>
              Файл и запись будут удалены. Если изображение используется как обложка, портрет или
              иллюстрация элемента мира, связь будет снята автоматически.
            </>
          }
          confirmLabel="Удалить"
          danger
          onConfirm={doDelete}
          onClose={() => setDeleteTarget(null)}
        />
      )}

      {/* Диалог: применение (портрет персонажа / изображение элемента мира) */}
      {applyDialog && (
        <Dialog
          title={applyDialog.mode === 'portrait' ? 'Портрет персонажа' : 'Изображение элемента мира'}
          onClose={() => setApplyDialog(null)}
        >
          <div className="dialog-form">
            {applyDialog.asset.dataUrl && (
              <img className="studio-apply-thumb" src={applyDialog.asset.dataUrl} alt="" />
            )}
            <label className="field">
              <span className="field__label">
                {applyDialog.mode === 'portrait' ? 'Персонаж' : 'Элемент мира'}
              </span>
              <select
                className="input"
                value={applyTargetId}
                disabled={busy}
                onChange={(e) => setApplyTargetId(e.target.value)}
              >
                <option value="">— Выберите —</option>
                {applyDialog.mode === 'portrait'
                  ? characters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))
                  : worldElements.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.category_name ? `${w.category_name}: ${w.title}` : w.title}
                      </option>
                    ))}
              </select>
            </label>
            <div className="row row--end">
              <button type="button" className="btn btn--ghost" onClick={() => setApplyDialog(null)} disabled={busy}>
                Отмена
              </button>
              <button type="button" className="btn" onClick={() => void confirmApply()} disabled={busy}>
                {busy ? 'Подождите…' : 'Применить'}
              </button>
            </div>
          </div>
        </Dialog>
      )}

      {/* WP13: диалог выбора серии для обложки (у книги нет серии). */}
      {seriesPick && (
        <Dialog title="Обложка серии" onClose={() => setSeriesPick(null)}>
          <div className="dialog-form">
            <p className="field__hint">
              У выбранной книги нет серии. Выберите серию, обложкой которой станет это изображение.
            </p>
            <label className="field">
              <span className="field__label">Серия</span>
              <select
                className="input"
                value={seriesPickTarget}
                disabled={busy}
                onChange={(e) => setSeriesPickTarget(e.target.value)}
              >
                <option value="">— Выберите серию —</option>
                {(library?.series ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            {(library?.series ?? []).length === 0 && (
              <p className="placeholder-note">
                Серий пока нет — создайте серию в библиотеке или в режиме «Обложки».
              </p>
            )}
            <div className="row row--end">
              <button type="button" className="btn btn--ghost" onClick={() => setSeriesPick(null)} disabled={busy}>
                Отмена
              </button>
              <button type="button" className="btn" onClick={confirmSeriesPick} disabled={busy}>
                {busy ? 'Подождите…' : 'Применить'}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );

  if (embedded) return <div className="studio-embedded">{body}</div>;

  return (
    <section className="screen screen--studio">
      <div className="library-head">
        <div>
          <h1>Арт-студия</h1>
          <p className="screen__subtitle">Обложки, иллюстрации и портреты — ТЗ 5.2 (WP12)</p>
        </div>
      </div>
      {body}
    </section>
  );
}

/** Результат генерации → ImageAssetView (для диалога применения). */
function resultToAsset(r: ImageGenerateResult): ImageAssetView {
  return {
    id: r.imageId,
    book_id: 0, // не используется в диалоге применения
    kind: (r.kind as ImageAssetView['kind']) ?? 'illustration',
    prompt: '',
    style: r.style,
    ratio: r.ratio,
    path: r.path,
    created_at: '',
    dataUrl: r.dataUrl
  };
}