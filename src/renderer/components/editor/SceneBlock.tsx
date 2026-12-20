import { useCallback, useEffect, useRef, useState } from 'react';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import * as api from '../../api';
import type { SceneLeaf, SceneView, SmartEditOp } from '../../api';
import { SMART_EDIT_OPS } from '../../api';
import Dialog from '../Dialog';
import RowMenu from '../RowMenu';
import { formatK } from '../../format';

// Блок одной сцены в редакторе (ТЗ 5.1.8, WP3): заголовок (инлайн-переименование),
// TipTap-контент, счётчики и статус автосохранения. Автосохранение —
// дебаунс 800 мс после последнего изменения; при размонтировании несохранённое
// дописывается немедленно.
//
// ВАЖНО: useEditor создаёт экземпляр один раз, поэтому колбэки прокидываются
// через ref-ы — иначе обработчики «запомнили» бы устаревшие замыкания.

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error';

const SAVE_LABELS: Record<SaveState, string> = {
  saved: 'Сохранено',
  dirty: 'Есть несохранённые изменения',
  saving: 'Сохранение…',
  error: 'Ошибка сохранения'
};

const AUTOSAVE_DELAY = 800;

/** Названия операций ум-редактирования (WP7, ТЗ 5.1.9). */
const SMART_LABELS: Record<SmartEditOp, string> = Object.fromEntries(
  SMART_EDIT_OPS.map((o) => [o.id, o.label])
) as Record<SmartEditOp, string>;

/** Состояние диалога ум-редактирования в блоке сцены. */
interface SmartEditUiState {
  op: SmartEditOp;
  requestId: string;
  text: string;
  streaming: boolean;
  stopped: boolean;
  error: string | null;
}

/** Позиция меню над выделением (координаты вьюпорта; меню position:fixed). */
interface SelInfo {
  from: number;
  to: number;
  x: number;
  y: number;
  below: boolean;
}

function parseContent(contentJson: string | null): object | undefined {
  if (!contentJson) return undefined;
  try {
    const parsed = JSON.parse(contentJson);
    if (parsed && parsed.type === 'doc') return parsed;
  } catch {
    // повреждённый JSON — начинаем с чистого документа
  }
  return undefined;
}

interface SceneBlockProps {
  scene: SceneLeaf & { contentJson: string | null };
  /** Порядковый номер сцены в книге (с 1) — для индикатора позиции. */
  number: number;
  font: string;
  onFocusScene: (id: number) => void;
  onSaved: (id: number, updated: SceneView) => void;
  onActivity: () => void;
  onRegister: (id: number, editor: Editor | null) => void;
  onSaveVersion: (sceneId: number, title: string) => void;
  onHistory: (sceneId: number, title: string) => void;
  onDelete: (sceneId: number, title: string) => void;
  onOpenInStructure: () => void;
}

export default function SceneBlock({
  scene,
  number,
  font,
  onFocusScene,
  onSaved,
  onActivity,
  onRegister,
  onSaveVersion,
  onHistory,
  onDelete,
  onOpenInStructure
}: SceneBlockProps) {
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(scene.title);

  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const sceneRef = useRef(scene);
  sceneRef.current = scene;

  const callbacksRef = useRef({ onFocusScene, onActivity });
  callbacksRef.current = { onFocusScene, onActivity };

  // WP7: ум-редактирование — меню над выделением + диалог результата.
  const [selInfo, setSelInfo] = useState<SelInfo | null>(null);
  const [editState, setEditState] = useState<SmartEditUiState | null>(null);
  const [applying, setApplying] = useState(false);
  const selRangeRef = useRef<{ from: number; to: number } | null>(null);
  const requestIdRef = useRef('');
  const updateSelectionRef = useRef<() => void>(() => {});

  const flush = useCallback(async () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const ed = editorRef.current;
    if (!ed) return;
    setSaveState('saving');
    try {
      const updated = await api.saveScene(sceneRef.current.id, JSON.stringify(ed.getJSON()), ed.getText());
      setSaveState('saved');
      onSaved(sceneRef.current.id, updated);
    } catch {
      setSaveState('error');
    }
  }, [onSaved]);

  const flushRef = useRef(flush);
  flushRef.current = flush;

  const editor = useEditor({
    extensions: [StarterKit],
    content: parseContent(scene.contentJson),
    editable: true,
    onUpdate: () => {
      dirtyRef.current = true;
      setSaveState('dirty');
      callbacksRef.current.onActivity();
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => void flushRef.current(), AUTOSAVE_DELAY);
    },
    onSelectionUpdate: () => updateSelectionRef.current(),
    onBlur: () => setSelInfo(null),
    onFocus: () => {
      callbacksRef.current.onFocusScene(sceneRef.current.id);
      callbacksRef.current.onActivity();
    },
    editorProps: {
      attributes: {
        class: 'editor-scene__content',
        'aria-label': `Текст сцены: ${scene.title}`,
        spellcheck: 'false'
      }
    }
  });
  editorRef.current = editor;

  // Регистрация экземпляра для панели инструментов (родитель хранит Map).
  useEffect(() => {
    onRegister(scene.id, editor);
    return () => onRegister(scene.id, null);
  }, [editor, scene.id, onRegister]);

  // При размонтировании (смена режима, уход с экрана) дописываем несохранённое.
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (dirtyRef.current) void flushRef.current();
    },
    []
  );

  const commitTitle = async () => {
    setEditingTitle(false);
    const next = titleDraft.trim();
    if (!next || next === scene.title) {
      setTitleDraft(scene.title);
      return;
    }
    try {
      await api.updateScene(scene.id, next, scene.synopsis ?? '');
      onSaved(scene.id, await api.getScene(scene.id));
    } catch {
      setTitleDraft(scene.title);
    }
  };

  // --- WP7: ум-редактирование (ТЗ 5.1.9) --------------------------------------

  // Позиция меню над выделением: координаты вьюпорта через coordsAtPos.
  const updateSelection = useCallback(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const { from, to, empty } = ed.state.selection;
    if (empty || from === to) {
      setSelInfo(null);
      return;
    }
    try {
      const startPos = ed.view.coordsAtPos(from);
      const endPos = ed.view.coordsAtPos(to);
      if (!startPos || !endPos) {
        setSelInfo(null);
        return;
      }
      // Возле верхней границы окна меню показываем под выделением.
      const below = startPos.top < 56;
      setSelInfo({
        from,
        to,
        x: (startPos.left + endPos.left) / 2,
        y: below ? endPos.bottom + 10 : startPos.top - 10,
        below
      });
    } catch {
      setSelInfo(null);
    }
  }, []);
  updateSelectionRef.current = updateSelection;

  // При прокрутке координаты устаревают — скрываем меню.
  useEffect(() => {
    if (!selInfo) return;
    const hide = () => setSelInfo(null);
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [selInfo]);

  // Подписка на стрим ум-редактирования, пока диалог открыт. События
  // фильтруются по requestId (как в генерации сцены).
  const editActive = editState !== null;
  useEffect(() => {
    if (!editActive) return;
    const offs: (() => void)[] = [];
    const c1 = api.onSmartChunk((p) => {
      if (p.requestId !== requestIdRef.current) return;
      setEditState((s) => (s ? { ...s, text: s.text + p.delta } : s));
    });
    const c2 = api.onSmartDone((p) => {
      if (p.requestId !== requestIdRef.current) return;
      setEditState((s) =>
        s ? { ...s, text: p.text || s.text, streaming: false, stopped: Boolean(p.stopped) } : s
      );
    });
    const c3 = api.onSmartError((p) => {
      if (p.requestId !== requestIdRef.current) return;
      setEditState((s) => (s ? { ...s, streaming: false, error: p.error } : s));
    });
    for (const fn of [c1, c2, c3]) if (fn) offs.push(fn);
    return () => {
      for (const fn of offs) fn();
    };
  }, [editActive]);

  const requestEdit = async (op: SmartEditOp, range: { from: number; to: number }, text: string) => {
    selRangeRef.current = range;
    requestIdRef.current = '';
    setSelInfo(null);
    setEditState({ op, requestId: '', text: '', streaming: true, stopped: false, error: null });
    try {
      const res = await api.startSmartEdit({ sceneId: scene.id, op, text });
      requestIdRef.current = res.requestId;
      setEditState((s) => (s ? { ...s, requestId: res.requestId } : s));
    } catch (e) {
      setEditState((s) =>
        s ? { ...s, streaming: false, error: e instanceof Error ? e.message : String(e) } : s
      );
    }
  };

  const startEdit = (op: SmartEditOp) => {
    const ed = editorRef.current;
    if (!ed || editState) return;
    const { from, to } = ed.state.selection;
    if (from === to) return;
    const text = ed.state.doc.textBetween(from, to);
    if (!text.trim()) return;
    void requestEdit(op, { from, to }, text);
  };

  // Повтор после ошибки — по сохранённому диапазону (выделение могло измениться).
  const retryEdit = () => {
    const st = editState;
    const range = selRangeRef.current;
    const ed = editorRef.current;
    if (!st || !range || !ed) return;
    const text = ed.state.doc.textBetween(range.from, range.to);
    if (!text.trim()) {
      setEditState((s) => (s ? { ...s, error: 'Выделение изменилось — выделите фрагмент заново' } : s));
      return;
    }
    void requestEdit(st.op, range, text);
  };

  const closeEdit = () => {
    if (requestIdRef.current) void api.stopSmartEdit(requestIdRef.current).catch(() => undefined);
    requestIdRef.current = '';
    selRangeRef.current = null;
    setEditState(null);
  };

  // Применение результата: снимок «до» → вставка в позицию выделения →
  // сохранение → снимок результата (origin 'ai_edit').
  const applyEdit = async () => {
    const ed = editorRef.current;
    const st = editState;
    const range = selRangeRef.current;
    if (!ed || !st || !range || !st.text.trim()) return;
    setApplying(true);
    try {
      const opLabel = SMART_LABELS[st.op].toLowerCase();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      // 1. Фиксируем текущее состояние и создаём страховочный снимок.
      await api.saveScene(scene.id, JSON.stringify(ed.getJSON()), ed.getText());
      await api.saveSceneVersion(scene.id, `Перед AI-редактированием (${opLabel})`, 'manual');
      // 2. Заменяем выделение результатом; «Продолжить» — вставляем в конец.
      const nodes = st.text.split('\n').map((line) =>
        line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' }
      );
      const target = st.op === 'continue' ? { from: range.to, to: range.to } : range;
      ed.chain().insertContentAt(target, nodes).run();
      // 3. Сохраняем результат и снимок результата.
      const updated = await api.saveScene(scene.id, JSON.stringify(ed.getJSON()), ed.getText());
      await api.saveSceneVersion(scene.id, `Результат AI-редактирования (${opLabel})`, 'ai_edit');
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      dirtyRef.current = false;
      setSaveState('saved');
      requestIdRef.current = '';
      selRangeRef.current = null;
      setEditState(null);
      onSaved(scene.id, updated);
    } catch (e) {
      setEditState((s) =>
        s ? { ...s, error: e instanceof Error ? e.message : String(e) } : s
      );
    } finally {
      setApplying(false);
    }
  };

  return (
    <section
      id={`editor-scene-${scene.id}`}
      className={`editor-scene${saveState === 'error' ? ' editor-scene--error' : ''}`}
      data-scene-id={scene.id}
    >
      <header className="editor-scene__head">
        <span className="editor-scene__num" title={`Сцена ${number}`}>
          {number}
        </span>
        {editingTitle ? (
          <input
            className="editor-scene__title-input"
            value={titleDraft}
            autoFocus
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void commitTitle();
              } else if (e.key === 'Escape') {
                setEditingTitle(false);
                setTitleDraft(scene.title);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="editor-scene__title"
            title="Нажмите, чтобы переименовать"
            onClick={() => {
              setTitleDraft(scene.title);
              setEditingTitle(true);
            }}
          >
            {scene.title}
          </button>
        )}
        <span className="editor-scene__spacer" />
        <RowMenu
          label={`Сцена: ${scene.title}`}
          items={[
            {
              label: 'Переименовать',
              onClick: () => {
                setTitleDraft(scene.title);
                setEditingTitle(true);
              }
            },
            { label: 'Сохранить версию…', onClick: () => onSaveVersion(scene.id, scene.title) },
            { label: 'История версий…', onClick: () => onHistory(scene.id, scene.title) },
            { label: 'Открыть в структуре', onClick: onOpenInStructure },
            { label: 'Удалить сцену…', danger: true, onClick: () => onDelete(scene.id, scene.title) }
          ]}
        />
      </header>

      <div className="editor-scene__body" style={{ fontFamily: font }}>
        <EditorContent editor={editor} />
        {/* WP7: меню ум-редактирования над выделенным фрагментом. */}
        {selInfo && !editState && (
          <div
            className="sel-menu"
            style={{
              left: Math.min(Math.max(selInfo.x, 240), Math.max(window.innerWidth - 240, 240)),
              top: selInfo.y,
              transform: selInfo.below ? 'translate(-50%, 0)' : 'translate(-50%, -100%)'
            }}
          >
            {SMART_EDIT_OPS.map((o) => (
              <button
                key={o.id}
                type="button"
                className="sel-menu__btn"
                title={`AI-редактирование: ${o.label.toLowerCase()}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => startEdit(o.id)}
              >
                {o.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <footer className="editor-scene__foot">
        <span>
          {scene.word_count} сл. · {formatK(scene.char_count)} зн.
        </span>
        <span className={`editor-scene__save editor-scene__save--${saveState}`}>{SAVE_LABELS[saveState]}</span>
      </footer>

      {/* WP7: диалог результата ум-редактирования. */}
      {editState && (
        <Dialog title={`AI-редактирование: ${SMART_LABELS[editState.op].toLowerCase()}`} onClose={closeEdit} wide>
          <div className="smart-edit">
            {editState.error ? (
              <p className="status-err">{editState.error}</p>
            ) : (
              <>
                <p className="smart-edit__hint">
                  {editState.streaming
                    ? editState.stopped
                      ? 'Обработка остановлена. Частичный результат можно применить или отменить.'
                      : 'Обработка… результат появится в поле ниже.'
                    : 'Проверьте результат — его можно поправить перед применением.'}
                </p>
                <textarea
                  className="smart-edit__text"
                  value={editState.text}
                  readOnly={editState.streaming}
                  rows={12}
                  onChange={(e) => setEditState((s) => (s ? { ...s, text: e.target.value } : s))}
                />
              </>
            )}
            <div className="row row--end">
              {editState.streaming && !editState.error && (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => {
                    if (requestIdRef.current) {
                      void api.stopSmartEdit(requestIdRef.current).catch(() => undefined);
                    }
                  }}
                >
                  Остановить
                </button>
              )}
              <button type="button" className="btn btn--ghost" onClick={closeEdit} disabled={applying}>
                {editState.streaming ? 'Отмена' : 'Закрыть'}
              </button>
              {!editState.streaming && editState.error && (
                <button type="button" className="btn" onClick={retryEdit}>
                  Повторить
                </button>
              )}
              {!editState.streaming && !editState.error && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void applyEdit()}
                  disabled={applying || !editState.text.trim()}
                >
                  {applying ? 'Применение…' : 'Применить'}
                </button>
              )}
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}