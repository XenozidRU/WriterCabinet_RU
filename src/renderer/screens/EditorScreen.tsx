import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import type { ChainedCommands } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import * as api from '../api';
import type { BookView, SceneView } from '../api';
import SceneBlock from '../components/editor/SceneBlock';
import VersionsDialog from '../components/VersionsDialog';
import { FormDialog, ConfirmDialog, dialogError } from '../components/structure/StructureDialogs';
import { formatInt, formatK } from '../format';

// Экран «Редактор» (ТЗ 5.1.8, WP3): блоки сцен с автосохранением, навигатор
// по главам/сценам, панель форматирования, «режим рукописи» (решение №10 —
// единый документ для чтения), индикатор позиции и выбор шрифта.

interface EditorScene {
  id: number;
  chapter_id: number;
  title: string;
  synopsis: string | null;
  word_count: number;
  sort_order: number;
  updated_at: string;
  char_count: number;
  preview: string | null;
  contentJson: string | null;
}

interface EditorChapter {
  id: number;
  title: string;
  word_count: number;
  char_count: number;
  scenes: EditorScene[];
}

// Шрифты (ТЗ 5.1.8: выбор гарнитуры, по умолчанию Roboto).
const FONTS: { id: string; label: string; css: string }[] = [
  { id: 'roboto', label: 'Roboto', css: "'Roboto', 'Segoe UI', sans-serif" },
  { id: 'georgia', label: 'Georgia', css: "Georgia, 'Times New Roman', serif" },
  { id: 'times', label: 'Times New Roman', css: "'Times New Roman', Times, serif" },
  { id: 'courier', label: 'Courier New', css: "'Courier New', Courier, monospace" },
  { id: 'verdana', label: 'Verdana', css: "Verdana, Geneva, sans-serif" }
];
const FONT_KEY = 'kabir.editor.font';

function initialFontId(): string {
  const saved = localStorage.getItem(FONT_KEY);
  return FONTS.some((f) => f.id === saved) ? (saved as string) : 'roboto';
}

// «Режим рукописи»: главы становятся заголовками 1-го уровня, сцены —
// содержимым; документ только для чтения, для непрерывного чтения текста.
function buildManuscriptDoc(chapters: EditorChapter[]): object {
  const content: object[] = [];
  for (const ch of chapters) {
    content.push({
      type: 'heading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: ch.title }]
    });
    for (const s of ch.scenes) {
      let children: object[] | null = null;
      try {
        const parsed = s.contentJson ? JSON.parse(s.contentJson) : null;
        if (parsed && parsed.type === 'doc' && Array.isArray(parsed.content)) children = parsed.content;
      } catch {
        children = null;
      }
      if (children && children.length > 0) content.push(...children);
      else content.push({ type: 'paragraph' });
    }
  }
  return { type: 'doc', content };
}

function ManuscriptView({ chapters, font }: { chapters: EditorChapter[]; font: string }) {
  const doc = useMemo(() => buildManuscriptDoc(chapters), [chapters]);
  const editor = useEditor({
    extensions: [StarterKit],
    content: doc,
    editable: false,
    editorProps: {
      attributes: { class: 'editor-manuscript__content', 'aria-label': 'Рукопись книги', spellcheck: 'false' }
    }
  });

  useEffect(() => {
    if (editor) editor.commands.setContent(doc);
  }, [doc, editor]);

  return (
    <div className="editor-manuscript" style={{ fontFamily: font }}>
      <EditorContent editor={editor} />
    </div>
  );
}

type EditorDialog =
  | { kind: 'save-version'; sceneId: number; title: string }
  | { kind: 'history'; sceneId: number; title: string }
  | { kind: 'delete-scene'; sceneId: number; title: string }
  | null;

interface EditorScreenProps {
  book: BookView;
  /** Сцена, на которую открыли редактор (из структуры или «Продолжить»). */
  initialSceneId: number | null;
  onBack: () => void;
  /** Вернуться к структуре книги (кнопка «Открыть в структуре»). */
  onOpenStructure: () => void;
}

export default function EditorScreen({ book, initialSceneId, onBack, onOpenStructure }: EditorScreenProps) {
  const [chapters, setChapters] = useState<EditorChapter[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSceneId, setActiveSceneId] = useState<number | null>(null);
  const [manuscript, setManuscript] = useState(false);
  const [fontId, setFontId] = useState<string>(initialFontId);
  const [remountKeys, setRemountKeys] = useState<Record<number, number>>({});
  const [dialog, setDialog] = useState<EditorDialog>(null);
  const [collapsedChapters, setCollapsedChapters] = useState<Set<number>>(new Set());
  const [marks, setMarks] = useState({
    bold: false,
    italic: false,
    strike: false,
    bulletList: false,
    orderedList: false,
    blockquote: false
  });

  const editorsRef = useRef(new Map<number, Editor>());
  const initialFocusRef = useRef<number | null>(initialSceneId);
  const activeSceneIdRef = useRef<number | null>(null);
  activeSceneIdRef.current = activeSceneId;

  const font = FONTS.find((f) => f.id === fontId)?.css ?? FONTS[0].css;

  // Загрузка структуры книги с содержимым всех сцен.
  const load = useCallback(
    async (focusSceneId?: number | null) => {
      setLoading(true);
      try {
        const tree = await api.getTree(book.id);
        const result: EditorChapter[] = [];
        for (const pl of tree?.plotlines ?? []) {
          for (const act of pl.acts) {
            for (const ch of act.chapters) {
              const full: SceneView[] = await Promise.all(ch.scenes.map((s) => api.getScene(s.id)));
              result.push({
                id: ch.id,
                title: ch.title,
                word_count: ch.word_count,
                char_count: ch.char_count,
                scenes: full.map((f, i) => ({
                  id: f.id,
                  chapter_id: f.chapter_id,
                  title: f.title,
                  synopsis: f.synopsis,
                  word_count: f.word_count,
                  sort_order: ch.scenes[i].sort_order,
                  updated_at: f.updated_at,
                  char_count: (f.content_text ?? '').length,
                  preview: (f.content_text ?? '').trim().slice(0, 80) || null,
                  contentJson: f.content_json
                }))
              });
            }
          }
        }
        setChapters(result);
        setError(null);

        const all = result.flatMap((c) => c.scenes);
        const wanted = focusSceneId !== undefined ? focusSceneId : initialFocusRef.current;
        initialFocusRef.current = null;
        const prevActive = activeSceneIdRef.current;
        const target =
          wanted != null && all.some((s) => s.id === wanted)
            ? wanted
            : prevActive != null && all.some((s) => s.id === prevActive)
              ? prevActive
              : (all[0]?.id ?? null);
        setActiveSceneId(target);
        if (target != null) {
          requestAnimationFrame(() => {
            document.getElementById(`editor-scene-${target}`)?.scrollIntoView({ block: 'start' });
          });
        }
      } catch (e) {
        setError(dialogError(e));
      } finally {
        setLoading(false);
      }
    },
    // activeSceneId читается внутри, но намеренно не в зависимостях:
    // перезагрузка не должна пересоздавать callback на каждый фокус.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [book.id]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const flatScenes = useMemo(() => chapters?.flatMap((c) => c.scenes) ?? [], [chapters]);
  const sceneNumber = useCallback(
    (id: number) => flatScenes.findIndex((s) => s.id === id) + 1,
    [flatScenes]
  );
  const chapterTitleOf = useCallback(
    (id: number) => chapters?.find((c) => c.scenes.some((s) => s.id === id))?.title ?? '',
    [chapters]
  );
  const totalWords = useMemo(() => flatScenes.reduce((a, s) => a + s.word_count, 0), [flatScenes]);
  const totalChars = useMemo(() => flatScenes.reduce((a, s) => a + s.char_count, 0), [flatScenes]);

  // --- Состояния и колбэки -----------------------------------------------

  const registerEditor = useCallback((id: number, editor: Editor | null) => {
    if (editor) editorsRef.current.set(id, editor);
    else editorsRef.current.delete(id);
  }, []);

  const refreshMarks = useCallback(() => {
    const ed = activeSceneId != null ? editorsRef.current.get(activeSceneId) : null;
    if (!ed) {
      setMarks({ bold: false, italic: false, strike: false, bulletList: false, orderedList: false, blockquote: false });
      return;
    }
    setMarks({
      bold: ed.isActive('bold'),
      italic: ed.isActive('italic'),
      strike: ed.isActive('strike'),
      bulletList: ed.isActive('bulletList'),
      orderedList: ed.isActive('orderedList'),
      blockquote: ed.isActive('blockquote')
    });
  }, [activeSceneId]);

  const handleSaved = useCallback((sceneId: number, updated: SceneView) => {
    setChapters((prev) => {
      if (!prev) return prev;
      return prev.map((ch) => {
        if (!ch.scenes.some((s) => s.id === sceneId)) return ch;
        const scenes = ch.scenes.map((s) =>
          s.id === sceneId
            ? {
                ...s,
                word_count: updated.word_count,
                char_count: (updated.content_text ?? '').length,
                preview: (updated.content_text ?? '').trim().slice(0, 80) || null,
                updated_at: updated.updated_at
              }
            : s
        );
        return {
          ...ch,
          scenes,
          word_count: scenes.reduce((a, s) => a + s.word_count, 0),
          char_count: scenes.reduce((a, s) => a + s.char_count, 0)
        };
      });
    });
  }, []);

  // Откат версии: содержимое меняется в БД — обновляем состояние и
  // перемонтируем блок сцены (key), чтобы TipTap перечитал документ.
  const handleRestored = useCallback((scene: SceneView) => {
    setChapters((prev) => {
      if (!prev) return prev;
      return prev.map((ch) => {
        if (!ch.scenes.some((s) => s.id === scene.id)) return ch;
        const scenes = ch.scenes.map((s) =>
          s.id === scene.id
            ? {
                ...s,
                word_count: scene.word_count,
                char_count: (scene.content_text ?? '').length,
                preview: (scene.content_text ?? '').trim().slice(0, 80) || null,
                contentJson: scene.content_json,
                updated_at: scene.updated_at
              }
            : s
        );
        return {
          ...ch,
          scenes,
          word_count: scenes.reduce((a, s) => a + s.word_count, 0),
          char_count: scenes.reduce((a, s) => a + s.char_count, 0)
        };
      });
    });
    setRemountKeys((prev) => ({ ...prev, [scene.id]: (prev[scene.id] ?? 0) + 1 }));
  }, []);

  const gotoScene = useCallback(
    (id: number) => {
      if (manuscript) setManuscript(false);
      setActiveSceneId(id);
      requestAnimationFrame(() => {
        document.getElementById(`editor-scene-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        editorsRef.current.get(id)?.commands.focus();
      });
    },
    [manuscript]
  );

  const addScene = async (chapterId: number) => {
    try {
      const created = await api.createScene(chapterId);
      await load(created.id);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const deleteScene = async (sceneId: number) => {
    try {
      await api.deleteScene(sceneId);
      await load();
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const toggleChapter = (id: number) => {
    setCollapsedChapters((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const changeFont = (id: string) => {
    setFontId(id);
    localStorage.setItem(FONT_KEY, id);
  };

  // Панель форматирования: команды применяются к активному блоку сцены.
  const run = (fn: (chain: ChainedCommands) => void) => {
    const ed = activeSceneId != null ? editorsRef.current.get(activeSceneId) : null;
    if (!ed) return;
    fn(ed.chain().focus());
    refreshMarks();
  };

  const toolbarButtons: { label: string; title: string; active?: boolean; onClick: () => void }[] = [
    { label: 'Ж', title: 'Полужирный (Ctrl+B)', active: marks.bold, onClick: () => run((c) => c.toggleBold()) },
    { label: 'К', title: 'Курсив (Ctrl+I)', active: marks.italic, onClick: () => run((c) => c.toggleItalic()) },
    { label: 'S', title: 'Зачёркнутый', active: marks.strike, onClick: () => run((c) => c.toggleStrike()) },
    { label: '•≡', title: 'Обычный список', active: marks.bulletList, onClick: () => run((c) => c.toggleBulletList()) },
    { label: '1≡', title: 'Нумерованный список', active: marks.orderedList, onClick: () => run((c) => c.toggleOrderedList()) },
    { label: '❝', title: 'Цитата', active: marks.blockquote, onClick: () => run((c) => c.toggleBlockquote()) }
  ];

  // --- Рендер --------------------------------------------------------------

  if (loading && !chapters) {
    return (
      <section className="screen screen--editor">
        <p className="placeholder-note">Загрузка книги…</p>
      </section>
    );
  }

  if (error && !chapters) {
    return (
      <section className="screen screen--editor">
        <div className="card">
          <h1>Редактор</h1>
          <p className="status-err">{error}</p>
          <div className="row">
            <button type="button" className="btn btn--ghost" onClick={onBack}>
              ← Назад
            </button>
            <button type="button" className="btn" onClick={() => void load()}>
              Повторить
            </button>
          </div>
        </div>
      </section>
    );
  }

  const hasScenes = flatScenes.length > 0;

  return (
    <section className="screen screen--editor">
      <div className="editor-topbar">
        <button type="button" className="btn btn--small btn--ghost" onClick={onBack} title="Вернуться к книге">
          ← Структура
        </button>
        <span className="editor-topbar__title" title={book.title}>
          {book.title}
        </span>
        <span className="editor-topbar__position">
          {activeSceneId != null
            ? `Сцена ${sceneNumber(activeSceneId)} из ${flatScenes.length} · ${chapterTitleOf(activeSceneId)}`
            : 'Сцены нет'}
        </span>
        <span className="editor-topbar__spacer" />
        <label className="editor-topbar__font">
          Шрифт
          <select className="input input--small" value={fontId} onChange={(e) => changeFont(e.target.value)}>
            {FONTS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={`btn btn--small${manuscript ? ' btn--accent' : ''}`}
          onClick={() => setManuscript((v) => !v)}
          title="Непрерывное чтение текста книги (решение №10)"
        >
          {manuscript ? '← К сценам' : 'Режим рукописи'}
        </button>
      </div>

      {!manuscript && (
        <div className="editor-toolbar" role="toolbar" aria-label="Форматирование текста">
          {toolbarButtons.map((b) => (
            <button
              key={b.title}
              type="button"
              className={`editor-toolbar__btn${b.active ? ' is-active' : ''}`}
              title={b.title}
              onClick={b.onClick}
              disabled={activeSceneId == null}
            >
              {b.label}
            </button>
          ))}
          <span className="editor-toolbar__sep" />
          <button
            type="button"
            className="editor-toolbar__btn"
            title="Отменить (Ctrl+Z)"
            onClick={() => run((c) => c.undo())}
            disabled={activeSceneId == null}
          >
            ↶
          </button>
          <button
            type="button"
            className="editor-toolbar__btn"
            title="Повторить (Ctrl+Shift+Z)"
            onClick={() => run((c) => c.redo())}
            disabled={activeSceneId == null}
          >
            ↷
          </button>
          {error && <span className="editor-toolbar__err">{error}</span>}
        </div>
      )}

      <div className="editor-main">
        <div className="editor-document">
          {!hasScenes ? (
            <div className="card">
              <h2>В книге пока нет сцен</h2>
              <p className="placeholder-note">
                Сначала постройте структуру: сюжетные линии → акты → главы → сцены. Сцены появятся здесь как блоки
                текста.
              </p>
              <div className="row">
                <button type="button" className="btn" onClick={onOpenStructure}>
                  Открыть структуру
                </button>
              </div>
            </div>
          ) : manuscript ? (
            <>
              <div className="editor-manuscript__meta">
                Режим рукописи · {formatInt(totalWords)} слов · {formatK(totalChars)} знаков · {flatScenes.length} сцен ·{' '}
                {chapters?.length ?? 0} глав
              </div>
              <ManuscriptView chapters={chapters ?? []} font={font} />
            </>
          ) : (
            (chapters ?? []).map((ch) => (
              <div key={ch.id} className="editor-chapter-group">
                <h2 className="editor-chapter-heading">
                  {ch.title}
                  <span className="editor-chapter-heading__stats">
                    {ch.scenes.length} сц. · {formatK(ch.char_count)} зн.
                  </span>
                </h2>
                {ch.scenes.map((s) => (
                  <SceneBlock
                    key={`${s.id}:${remountKeys[s.id] ?? 0}`}
                    scene={s}
                    number={sceneNumber(s.id)}
                    font={font}
                    onFocusScene={setActiveSceneId}
                    onSaved={handleSaved}
                    onActivity={refreshMarks}
                    onRegister={registerEditor}
                    onSaveVersion={(sceneId, title) => setDialog({ kind: 'save-version', sceneId, title })}
                    onHistory={(sceneId, title) => setDialog({ kind: 'history', sceneId, title })}
                    onDelete={(sceneId, title) => setDialog({ kind: 'delete-scene', sceneId, title })}
                    onOpenInStructure={onOpenStructure}
                  />
                ))}
                {ch.scenes.length === 0 && (
                  <p className="placeholder-note">В главе нет сцен — добавьте через «+ Сцена» в навигаторе.</p>
                )}
              </div>
            ))
          )}
        </div>

        <aside className="editor-navigator" aria-label="Навигатор по главам и сценам">
          <div className="editor-navigator__head">
            <span>Навигатор</span>
            <span className="editor-navigator__count">
              {flatScenes.length} сц. · {totalWords} сл.
            </span>
          </div>
          <div className="editor-navigator__list">
            {(chapters ?? []).map((ch) => {
              const collapsed = collapsedChapters.has(ch.id);
              return (
                <div key={ch.id} className="editor-navigator__chapter">
                  <button
                    type="button"
                    className="editor-navigator__chapter-head"
                    onClick={() => toggleChapter(ch.id)}
                    aria-expanded={!collapsed}
                  >
                    <span className="editor-navigator__chevron">{collapsed ? '▸' : '▾'}</span>
                    <span className="editor-navigator__chapter-title" title={ch.title}>
                      {ch.title}
                    </span>
                    <span className="editor-navigator__chapter-stats">{ch.scenes.length}</span>
                  </button>
                  {!collapsed && (
                    <>
                      {ch.scenes.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className={`editor-navigator__scene${s.id === activeSceneId ? ' is-active' : ''}`}
                          onClick={() => gotoScene(s.id)}
                          title={s.title}
                        >
                          <span className="editor-navigator__scene-preview">{s.preview || '— пусто —'}</span>
                          <span className="editor-navigator__scene-words">{formatK(s.char_count)} зн.</span>
                        </button>
                      ))}
                      <button type="button" className="editor-navigator__add" onClick={() => void addScene(ch.id)}>
                        + Сцена
                      </button>
                    </>
                  )}
                </div>
              );
            })}
            {(chapters ?? []).length === 0 && (
              <p className="placeholder-note">Структура пуста — добавьте главы в разделе «Структура».</p>
            )}
          </div>
        </aside>
      </div>

      {dialog?.kind === 'save-version' && (
        <FormDialog
          title={`Сохранить версию — «${dialog.title}»`}
          submitLabel="Сохранить версию"
          fields={[
            {
              name: 'comment',
              label: 'Комментарий (необязательно)',
              kind: 'text',
              placeholder: 'Например: после правки редактора',
              value: ''
            }
          ]}
          onSubmit={async (values) => {
            await api.saveSceneVersion(dialog.sceneId, values.comment ?? '');
          }}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'history' && (
        <VersionsDialog
          sceneId={dialog.sceneId}
          sceneTitle={dialog.title}
          onClose={() => setDialog(null)}
          onRestored={(scene) => handleRestored(scene)}
        />
      )}

      {dialog?.kind === 'delete-scene' && (
        <ConfirmDialog
          title="Удалить сцену?"
          message={
            <>
              Сцена «{dialog.title}» будет удалена вместе с историей версий. Это действие нельзя отменить.
            </>
          }
          confirmLabel="Удалить"
          danger
          onConfirm={async () => {
            await deleteScene(dialog.sceneId);
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </section>
  );
}