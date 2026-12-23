import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applySceneSync,
  getTree,
  getGenContextPreview,
  listCharactersForBook,
  listSceneChars,
  listSceneRefs,
  listStyles,
  onGenChunk,
  onGenDone,
  onGenError,
  onGenPhase,
  onSyncError,
  onSyncProposal,
  setSceneChars,
  setSceneRefs,
  startGeneration,
  startSceneSync,
  stopGeneration,
  stopSceneSync,
  type BookView,
  type CharacterView,
  type GenContextPreview,
  type SceneRefView,
  type StyleView,
  type StructureTree,
  type SyncProposalEvent
} from '../../api';
import Dialog from '../Dialog';
import SyncDialog from './SyncDialog';

// Панель генерации текста сцены (WP6, ТЗ 5.1.6): выбор главы/сцены,
// «Определить контекст», мультивыбор сцен-референсов, чипы персонажей,
// «Стиль написания», тумблер «Очеловечить текст», комментарии (лимит 1000),
// стриминг результата с сохранением в сцену. «Синхронизировать по тексту
// сцены» (WP10): сверка с базой знаний, предложения — только с подтверждением
// автора (решение О4).

const COMMENT_MAX = 1000;
const sceneKey = (bookId: number) => `kabir.texttab.scene.${bookId}`;

interface ChapterOption {
  id: number;
  title: string;
  path: string;
  scenes: { id: number; title: string; word_count: number }[];
}

function flattenChapters(tree: StructureTree): ChapterOption[] {
  const out: ChapterOption[] = [];
  for (const pl of tree.plotlines) {
    for (const act of pl.acts) {
      for (const ch of act.chapters) {
        out.push({
          id: ch.id,
          title: ch.title,
          path: `${pl.name} → ${act.name}`,
          scenes: ch.scenes.map((s) => ({ id: s.id, title: s.title, word_count: s.word_count }))
        });
      }
    }
  }
  return out;
}

interface TextTabProps {
  book: BookView;
  /** Открыть редактор на сцене («Показать текст»). */
  onOpenScene: (sceneId: number) => void;
}

export default function TextTab({ book, onOpenScene }: TextTabProps) {
  const [tree, setTree] = useState<StructureTree | null>(null);
  const [chapterId, setChapterId] = useState<number | ''>('');
  const [sceneId, setSceneId] = useState<number | ''>('');
  const [characters, setCharacters] = useState<CharacterView[]>([]);
  const [charIds, setCharIds] = useState<number[]>([]);
  const [refs, setRefs] = useState<SceneRefView[]>([]);
  const [refsDialog, setRefsDialog] = useState(false);
  const [styles, setStyles] = useState<StyleView[]>([]);
  const [styleId, setStyleId] = useState<number | ''>('');
  const [humanize, setHumanize] = useState(false);
  const [comment, setComment] = useState('');

  const [ctxPreview, setCtxPreview] = useState<GenContextPreview | null>(null);
  const [ctxBusy, setCtxBusy] = useState(false);

  // Состояние стриминга.
  const [reqId, setReqId] = useState<string | null>(null);
  const [phase, setPhase] = useState<'generate' | 'humanize'>('generate');
  const [streamText, setStreamText] = useState('');
  const [doneInfo, setDoneInfo] = useState<{ saved: boolean; stopped: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeReqRef = useRef<string | null>(null);

  // Состояние синхронизации с базой знаний (WP10).
  const syncReqRef = useRef<string | null>(null);
  const [syncDialog, setSyncDialog] = useState(false);
  const [syncLoading, setSyncLoading] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncProposalEvent | null>(null);
  const [syncApplying, setSyncApplying] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);

  const chapters = useMemo(() => (tree ? flattenChapters(tree) : []), [tree]);
  const currentChapter = chapters.find((c) => c.id === chapterId) ?? null;

  // --- Загрузка данных ---------------------------------------------------------

  const reload = useCallback(async () => {
    const [t, chars, st] = await Promise.all([
      getTree(book.id),
      // '[v9]' Персонажи книги + её серии (участники сцены могут быть серийными).
      listCharactersForBook(book.id),
      listStyles(book.id)
    ]);
    setTree(t);
    setCharacters(chars);
    setStyles(st);
  }, [book.id]);

  useEffect(() => {
    setTree(null);
    setChapterId('');
    setSceneId('');
    setRefs([]);
    setCharIds([]);
    setCtxPreview(null);
    setDoneInfo(null);
    setError(null);
    setSyncDialog(false);
    setSyncResult(null);
    setSyncNote(null);
    reload().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [reload]);

  // Восстановление последней сцены и загрузка её референсов/персонажей.
  useEffect(() => {
    if (!tree) return;
    const flat = flattenChapters(tree);
    let savedScene = 0;
    try {
      savedScene = Number(localStorage.getItem(sceneKey(book.id)) || '0');
    } catch {
      savedScene = 0;
    }
    let targetChapter = 0;
    let targetScene = 0;
    if (savedScene) {
      outer: for (const ch of flat) {
        if (ch.scenes.some((s) => s.id === savedScene)) {
          targetChapter = ch.id;
          targetScene = savedScene;
          break outer;
        }
      }
    }
    if (!targetScene && flat.length) {
      const first = flat.find((ch) => ch.scenes.length) ?? flat[0];
      targetChapter = first.id;
      targetScene = first.scenes.length ? first.scenes[0].id : 0;
    }
    setChapterId(targetChapter || '');
    setSceneId(targetScene || '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree]);

  const loadSceneData = useCallback(
    async (sid: number) => {
      try {
        const [r, c] = await Promise.all([listSceneRefs(sid), listSceneChars(sid)]);
        setRefs(r);
        setCharIds(c.map((x) => x.id));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    []
  );

  useEffect(() => {
    setCtxPreview(null);
    setDoneInfo(null);
    if (sceneId !== '') {
      void loadSceneData(Number(sceneId));
      try {
        localStorage.setItem(sceneKey(book.id), String(sceneId));
      } catch {
        /* localStorage может быть недоступен */
      }
    } else {
      setRefs([]);
      setCharIds([]);
    }
  }, [sceneId, book.id, loadSceneData]);

  // --- Стриминг (события gen:*) ---------------------------------------------------

  useEffect(() => {
    const offChunk = onGenChunk((p) => {
      if (p.requestId !== activeReqRef.current) return;
      setStreamText((t) => t + p.delta);
    });
    const offPhase = onGenPhase((p) => {
      if (p.requestId !== activeReqRef.current) return;
      setPhase(p.phase);
      if (p.phase === 'humanize') setStreamText(''); // результат фазы «очеловечить» заменяет текст
    });
    const offDone = onGenDone((p) => {
      if (p.requestId !== activeReqRef.current || p.kind !== 'scene_generation') return;
      activeReqRef.current = null;
      setReqId(null);
      setDoneInfo({ saved: Boolean(p.saved), stopped: Boolean(p.stopped) });
      if (p.text) setStreamText(p.text);
    });
    const offError = onGenError((p) => {
      if (p.requestId !== activeReqRef.current) return;
      activeReqRef.current = null;
      setReqId(null);
      setError(p.error);
    });
    return () => {
      offChunk?.();
      offPhase?.();
      offDone?.();
      offError?.();
    };
  }, []);

  // --- События синхронизации (WP10) -------------------------------------------------

  useEffect(() => {
    const offProposal = onSyncProposal((p) => {
      if (p.requestId !== syncReqRef.current) return;
      syncReqRef.current = null;
      setSyncLoading(false);
      setSyncResult(p);
    });
    const offError = onSyncError((p) => {
      if (p.requestId !== syncReqRef.current) return;
      syncReqRef.current = null;
      setSyncLoading(false);
      setSyncDialog(false);
      if (p.stopped) setSyncNote('Синхронизация остановлена — ничего не записано.');
      else setError(p.error);
    });
    return () => {
      offProposal?.();
      offError?.();
    };
  }, []);

  // --- Действия ---------------------------------------------------------------------

  const onDetectContext = async () => {
    if (sceneId === '') return;
    setCtxBusy(true);
    setError(null);
    try {
      setCtxPreview(await getGenContextPreview(Number(sceneId)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCtxBusy(false);
    }
  };

  const toggleChar = async (id: number) => {
    if (sceneId === '') return;
    const next = charIds.includes(id) ? charIds.filter((x) => x !== id) : [...charIds, id];
    setCharIds(next);
    try {
      await setSceneChars(Number(sceneId), next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setCharIds(charIds);
    }
  };

  const saveRefs = async (ids: number[]) => {
    if (sceneId === '') return;
    try {
      setRefs(await setSceneRefs(Number(sceneId), ids));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onGenerate = async () => {
    if (sceneId === '' || reqId) return;
    setError(null);
    setDoneInfo(null);
    setStreamText('');
    setPhase('generate');
    try {
      const res = await startGeneration({
        sceneId: Number(sceneId),
        characterIds: charIds,
        styleId: styleId === '' ? null : Number(styleId),
        humanize,
        comment: comment.trim() || undefined
      });
      activeReqRef.current = res.requestId;
      setReqId(res.requestId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onStop = async () => {
    if (!reqId) return;
    try {
      await stopGeneration(reqId);
    } catch {
      /* остановка могла уже завершиться */
    }
  };

  // --- Действия синхронизации (WP10) --------------------------------------------------

  const onSync = async () => {
    if (sceneId === '' || syncReqRef.current) return;
    setError(null);
    setSyncNote(null);
    setSyncResult(null);
    setSyncLoading(true);
    setSyncDialog(true);
    try {
      const res = await startSceneSync(Number(sceneId));
      syncReqRef.current = res.requestId;
    } catch (e) {
      syncReqRef.current = null;
      setSyncLoading(false);
      setSyncDialog(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onSyncCancel = async () => {
    if (syncReqRef.current) {
      try {
        await stopSceneSync(syncReqRef.current);
      } catch {
        /* остановка могла уже завершиться */
      }
      syncReqRef.current = null;
      setSyncLoading(false);
    }
    setSyncDialog(false);
  };

  const onApplySync = async (ids: string[]) => {
    const rid = syncReqRef.current;
    if (!rid || ids.length === 0) return;
    setSyncApplying(true);
    try {
      const res = await applySceneSync(rid, ids);
      syncReqRef.current = null;
      setSyncDialog(false);
      setSyncResult(null);
      setSyncNote(
        res.skipped.length
          ? `Синхронизация: применено ${res.applied}, пропущено ${res.skipped.length}.`
          : `Синхронизация: применено ${res.applied}.`
      );
      void reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncApplying(false);
    }
  };

  const streaming = reqId !== null;
  const totalScenes = chapters.reduce((n, c) => n + c.scenes.length, 0);

  return (
    <div className="gen">
      <div className="gen__head">
        <h2>Генерация текста сцены</h2>
        <p className="panel-hint">
          Выберите сцену, отметьте референсы и персонажей — текст сгенерируется с учётом контекста
          книги и сохранится в сцену.
        </p>
      </div>

      {totalScenes === 0 && (
        <div className="card">
          <p className="placeholder-note">
            В книге пока нет сцен. Создайте сцену на вкладке «Структура», затем вернитесь сюда.
          </p>
        </div>
      )}

      {totalScenes > 0 && (
        <>
          {/* Выбор главы и сцены */}
          <div className="card gen__picker">
            <div className="gen__picker-row">
              <label className="field">
                <span className="field__label">Глава</span>
                <select
                  className="input"
                  value={chapterId}
                  onChange={(e) => {
                    const cid = e.target.value === '' ? '' : Number(e.target.value);
                    setChapterId(cid);
                    const ch = chapters.find((c) => c.id === cid);
                    setSceneId(ch && ch.scenes.length ? ch.scenes[0].id : '');
                  }}
                >
                  <option value="" disabled>
                    Выберите главу…
                  </option>
                  {chapters.map((ch, i) => (
                    <option key={ch.id} value={ch.id}>
                      {i + 1}. {ch.title || 'Без названия'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field__label">Сцена</span>
                <select
                  className="input"
                  value={sceneId}
                  onChange={(e) => setSceneId(e.target.value === '' ? '' : Number(e.target.value))}
                  disabled={!currentChapter || currentChapter.scenes.length === 0}
                >
                  {currentChapter && currentChapter.scenes.length === 0 && (
                    <option value="">В главе нет сцен</option>
                  )}
                  {currentChapter?.scenes.map((s, i) => (
                    <option key={s.id} value={s.id}>
                      {i + 1}. {s.title || 'Без названия'}
                    </option>
                  ))}
                </select>
              </label>
              {sceneId !== '' && (
                <button
                  type="button"
                  className="btn btn--small btn--ghost"
                  title="Открыть сцену в редакторе"
                  onClick={() => onOpenScene(Number(sceneId))}
                >
                  Открыть в редакторе
                </button>
              )}
            </div>
            {currentChapter && <p className="gen__path">{currentChapter.path}</p>}
          </div>

          {/* Контекст: референсы, персонажи, стиль */}
          <div className="card gen__context">
            <div className="gen__context-row">
              <button
                type="button"
                className="btn btn--small"
                onClick={() => void onDetectContext()}
                disabled={sceneId === '' || ctxBusy}
              >
                {ctxBusy ? 'Определяю…' : 'Определить контекст'}
              </button>
              <button type="button" className="btn btn--small btn--ghost" onClick={() => setRefsDialog(true)} disabled={sceneId === ''}>
                Сцены-референсы{refs.length ? ` (${refs.length})` : ''}
              </button>
              <label className="gen__style-select">
                <span className="field__label">Стиль написания</span>
                <select
                  className="input input--small"
                  value={styleId}
                  onChange={(e) => setStyleId(e.target.value === '' ? '' : Number(e.target.value))}
                >
                  <option value="">Без стиля</option>
                  {styles.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="gen__humanize">
                <input
                  type="checkbox"
                  checked={humanize}
                  onChange={(e) => setHumanize(e.target.checked)}
                  disabled={streaming}
                />
                <span>Очеловечить текст</span>
              </label>
            </div>

            {refs.length > 0 && (
              <div className="gen__chips">
                {refs.map((r) => (
                  <span key={r.id} className="badge badge--small gen__chip" title={r.excerpt}>
                    {r.title}
                  </span>
                ))}
              </div>
            )}

            {characters.length > 0 && (
              <div className="gen__chips">
                {characters.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`gen__char-chip${charIds.includes(c.id) ? ' gen__char-chip--on' : ''}`}
                    aria-pressed={charIds.includes(c.id)}
                    disabled={streaming}
                    title={c.series_id != null ? 'Персонаж серии — общий для всех книг цикла' : 'Персонаж книги'}
                    onClick={() => void toggleChar(c.id)}
                  >
                    {c.name}
                    {c.series_id != null && <span className="gen__char-chip-series">серия</span>}
                  </button>
                ))}
              </div>
            )}

            {ctxPreview && (
              <div className="gen__ctx-info">
                <span>
                  Контекст: {ctxPreview.context.sections.length} секций, ~
                  {ctxPreview.context.estimatedTokens.toLocaleString('ru-RU')} токенов; референсов:{' '}
                  {ctxPreview.references.length}, персонажей: {ctxPreview.characters.length}.
                </span>
                <span className="gen__ctx-sections">
                  {ctxPreview.context.sections.map((s) => s.name).join(' · ')}
                </span>
              </div>
            )}
          </div>

          {/* Комментарии и запуск */}
          <div className="card gen__run">
            <label className="field">
              <span className="field__label">
                Комментарии к заданию{' '}
                <span className={`gen__counter${comment.length > COMMENT_MAX - 100 ? ' gen__counter--warn' : ''}`}>
                  {comment.length} / {COMMENT_MAX}
                </span>
              </span>
              <textarea
                className="input dialog-form__textarea"
                rows={3}
                maxLength={COMMENT_MAX}
                placeholder="Что должно произойти в сцене, на что обратить внимание…"
                value={comment}
                disabled={streaming}
                onChange={(e) => setComment(e.target.value)}
              />
            </label>

            <div className="row gen__run-row">
              <button
                type="button"
                className="btn btn--accent"
                onClick={() => void onGenerate()}
                disabled={sceneId === '' || streaming}
              >
                {streaming ? 'Генерация…' : 'Сгенерировать текст'}
              </button>
              {streaming && (
                <button type="button" className="btn btn--danger-ghost" onClick={() => void onStop()}>
                  Остановить
                </button>
              )}
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => void onSync()}
                disabled={sceneId === '' || syncLoading || streaming}
                title="Сверить текст сцены с базой знаний и предложить обновления"
              >
                Синхронизировать по тексту сцены
              </button>
            </div>

            {error && <p className="status-err">{error}</p>}
            {syncNote && <p className="status-ok" role="status">{syncNote}</p>}

            {streaming && (
              <div className="gen__status" role="status">
                {phase === 'generate' ? 'Генерация текста сцены…' : 'Очеловечивание текста…'}
              </div>
            )}

            {doneInfo && !streaming && (
              <div className={`banner ${doneInfo.saved ? 'banner--ok' : 'banner--warn'}`} role="status">
                {doneInfo.saved ? (
                  <>
                    <span>
                      {doneInfo.stopped
                        ? 'Генерация остановлена — сохранена частичная версия текста.'
                        : 'Текст сцены готов и сохранён в сцену.'}
                    </span>
                    <button
                      type="button"
                      className="btn btn--small"
                      onClick={() => sceneId !== '' && onOpenScene(Number(sceneId))}
                    >
                      Показать текст
                    </button>
                  </>
                ) : (
                  <span>Генерация остановлена — текст не сохранён.</span>
                )}
              </div>
            )}

            {(streamText || streaming) && (
              <div className="gen__output" aria-live="polite">
                {streamText}
                {streaming && <span className="gen__cursor" aria-hidden="true" />}
              </div>
            )}
          </div>
        </>
      )}

      {refsDialog && tree && (
        <RefsDialog
          tree={tree}
          targetSceneId={sceneId === '' ? 0 : Number(sceneId)}
          selected={refs.map((r) => r.id)}
          onSave={(ids) => {
            void saveRefs(ids);
            setRefsDialog(false);
          }}
          onClose={() => setRefsDialog(false)}
        />
      )}

      {syncDialog && (
        <SyncDialog
          loading={syncLoading}
          result={syncResult}
          applying={syncApplying}
          onCancel={() => void onSyncCancel()}
          onApply={(ids) => void onApplySync(ids)}
        />
      )}
    </div>
  );
}

// --- Диалог выбора сцен-референсов (мультивыбор, ТЗ 5.1.6) ----------------------

function RefsDialog({
  tree,
  targetSceneId,
  selected,
  onSave,
  onClose
}: {
  tree: StructureTree;
  targetSceneId: number;
  selected: number[];
  onSave: (ids: number[]) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<number[]>(selected);

  const all = useMemo(() => {
    const out: { id: number; title: string; path: string }[] = [];
    for (const pl of tree.plotlines) {
      for (const act of pl.acts) {
        for (const ch of act.chapters) {
          for (const s of ch.scenes) {
            out.push({
              id: s.id,
              title: s.title || 'Без названия',
              path: `${pl.name} → ${act.name} → ${ch.title || 'Глава'}`
            });
          }
        }
      }
    }
    return out;
  }, [tree]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter(
      (s) => s.id !== targetSceneId && (!q || s.title.toLowerCase().includes(q) || s.path.toLowerCase().includes(q))
    );
  }, [all, query, targetSceneId]);

  const toggle = (id: number) =>
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <Dialog title="Сцены-референсы" onClose={onClose} wide>
      <p className="panel-hint">
        Отметьте сцены, на которые стоит ориентироваться при генерации (стиль, события, персонажи).
      </p>
      <input
        className="input"
        placeholder="Поиск сцены…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoFocus
      />
      <div className="scene-insert__list gen__refs-list">
        {filtered.length === 0 && <p className="chat__history-empty">Сцены не найдены.</p>}
        {filtered.map((s) => (
          <label key={s.id} className="gen__ref-item">
            <input type="checkbox" checked={picked.includes(s.id)} onChange={() => toggle(s.id)} />
            <span className="gen__ref-info">
              <span className="gen__ref-title">{s.title}</span>
              <span className="gen__ref-path">{s.path}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          Отмена
        </button>
        <button type="button" className="btn" onClick={() => onSave(picked)}>
          Сохранить ({picked.length})
        </button>
      </div>
    </Dialog>
  );
}