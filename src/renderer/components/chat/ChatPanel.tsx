import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearBookHistory,
  createChat,
  deleteChat,
  getRagStatus,
  getTree,
  insertTextIntoScene,
  listCharactersForBook,
  listChats,
  listChatMessages,
  onAiChunk,
  onAiDone,
  onAiError,
  ragReindex,
  renameChat,
  sendChatMessage,
  setChatMemory,
  stopChatStream,
  type BookView,
  type ChatMention,
  type ChatMessageView,
  type ChatView,
  type RagStatusView,
  type SceneLeaf
} from '../../api';
import Dialog from '../Dialog';
import ConnectionDialog from './ConnectionDialog';

// ИИ-чат книги (WP5, ТЗ 5.1.10, 4.3): стриминг ответов, история чатов,
// слайдер памяти, упоминания @сцена / #персонаж, индикатор контекста,
// RAG-статус и вставка результата в сцену.

const HINTS_KEY = 'kabir.chat.hints.v1';

const HINTS = [
  'Упомяните сцену через @ и персонажа через # — ответ будет учитыватся глубже.',
  'Слайдер «Память» — сколько последних сообщений чата передаётся модели.',
  'Готовый ответ можно вставить в сцену кнопкой «Вставить в сцену».'
];

interface SceneOption {
  id: number;
  title: string;
  path: string;
}

interface CharacterOption {
  id: number;
  name: string;
  /** '[v9]' Персонаж серии (виден во всех книгах цикла) — помечается в автодополнении. */
  series?: boolean;
}

interface AutocompleteState {
  kind: 'scene' | 'character';
  query: string;
  start: number; // позиция '@' или '#' в тексте
  items: (SceneOption | CharacterOption)[];
  selected: number;
}

interface ChatPanelProps {
  book: BookView;
  /** Открыть редактор на сцене (после вставки). */
  onOpenScene?: (sceneId: number) => void;
}

export default function ChatPanel({ book, onOpenScene }: ChatPanelProps) {
  const [chats, setChats] = useState<ChatView[]>([]);
  const [currentChat, setCurrentChat] = useState<ChatView | null>(null);
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [contextInfo, setContextInfo] = useState<{ estimatedTokens?: number | null; ragUsed?: boolean } | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [connOpen, setConnOpen] = useState(false);
  const [insertFor, setInsertFor] = useState<ChatMessageView | null>(null);
  const [insertedSceneId, setInsertedSceneId] = useState<number | null>(null);

  const [scenes, setScenes] = useState<SceneOption[]>([]);
  const [characters, setCharacters] = useState<CharacterOption[]>([]);
  const [autocomplete, setAutocomplete] = useState<AutocompleteState | null>(null);

  const [ragStatus, setRagStatus] = useState<RagStatusView | null>(null);
  const [reindexing, setReindexing] = useState(false);

  const [hintsHidden, setHintsHidden] = useState(() => {
    try {
      return localStorage.getItem(HINTS_KEY) === 'hidden';
    } catch {
      return false;
    }
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const currentChatRef = useRef<ChatView | null>(null);
  currentChatRef.current = currentChat;

  const refreshChats = useCallback(async () => {
    const list = await listChats(book.id);
    setChats(list);
    return list;
  }, [book.id]);

  const openChat = useCallback(async (chat: ChatView) => {
    setCurrentChat(chat);
    setStreamText('');
    setStreaming(false);
    setContextInfo(null);
    const list = await listChatMessages(chat.id);
    setMessages(list.filter((m) => m.role !== 'system'));
  }, []);

  // Первая загрузка при открытии книги: чаты, сцены, персонажи, RAG-статус.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await refreshChats();
        if (cancelled) return;
        if (list.length > 0) {
          await openChat(list[0]);
        } else {
          const chat = await createChat(book.id);
          if (!cancelled) await openChat(chat);
        }
        const tree = await getTree(book.id);
        if (cancelled) return;
        const opts: SceneOption[] = [];
        for (const pl of tree?.plotlines || []) {
          for (const act of pl.acts) {
            for (const ch of act.chapters) {
              for (const sc of ch.scenes) {
                opts.push({ id: sc.id, title: sc.title, path: `${pl.name} / ${act.name} / ${ch.title} / ${sc.title}` });
              }
            }
          }
        }
        setScenes(opts);
        // '[v9]' Персонажи книги + её серии (серийные помечаются в автодополнении).
        const chars = await listCharactersForBook(book.id);
        if (!cancelled)
          setCharacters(
            chars.map((c) => ({ id: c.id, name: c.name, series: c.series_id != null }))
          );
        const rs = await getRagStatus();
        if (!cancelled) setRagStatus(rs);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  // Подписки на стриминг (одни на всё время жизни панели).
  useEffect(() => {
    const offChunk = onAiChunk((p) => {
      if (currentChatRef.current?.id !== p.chatId) return;
      setStreaming(true);
      setStreamText((prev) => prev + p.delta);
    });
    const offDone = onAiDone(async (p) => {
      if (currentChatRef.current?.id !== p.chatId) return;
      setStreaming(false);
      setStreamText('');
      setContextInfo(p.context || null);
      const chat = currentChatRef.current;
      if (chat) {
        const list = await listChatMessages(chat.id);
        setMessages(list.filter((m) => m.role !== 'system'));
        // Заголовок чата мог обновиться (первое сообщение).
        const chatsList = await listChats(book.id);
        setChats(chatsList);
        const updated = chatsList.find((c) => c.id === chat.id);
        if (updated) setCurrentChat(updated);
      }
    });
    const offError = onAiError((p) => {
      if (currentChatRef.current?.id !== p.chatId) return;
      setStreaming(false);
      setStreamText('');
      setError(p.error);
    });
    return () => {
      offChunk?.();
      offDone?.();
      offError?.();
    };
  }, [book.id]);

  // Автопрокрутка к последнему сообщению.
  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streamText]);

  // --- Упоминания -------------------------------------------------------------

  const extractMentions = useCallback(
    (text: string): ChatMention[] => {
      const out: ChatMention[] = [];
      for (const sc of scenes) {
        if (sc.title && text.includes(`@${sc.title}`)) out.push({ type: 'scene', id: sc.id });
      }
      for (const ch of characters) {
        if (ch.name && text.includes(`#${ch.name}`)) out.push({ type: 'character', id: ch.id });
      }
      // Дедупликация по типу+id.
      const seen = new Set<string>();
      return out.filter((m) => {
        const key = `${m.type}:${m.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    },
    [scenes, characters]
  );

  const updateAutocomplete = useCallback(
    (text: string, caret: number) => {
      // Ищем '@' или '#' непосредственно перед курсором (без пробелов внутри).
      let i = caret - 1;
      while (i >= 0 && !/\s/.test(text[i]) && text[i] !== '@' && text[i] !== '#') i--;
      if (i < 0) {
        setAutocomplete(null);
        return;
      }
      const sigil = text[i];
      if (sigil !== '@' && sigil !== '#') {
        setAutocomplete(null);
        return;
      }
      const kind: 'scene' | 'character' = sigil === '@' ? 'scene' : 'character';
      const query = text.slice(i + 1, caret).toLowerCase();
      const source: (SceneOption | CharacterOption)[] = kind === 'scene' ? scenes : characters;
      const matches = (it: SceneOption | CharacterOption) => {
        if (!query) return true;
        const label = 'path' in it ? it.title : it.name;
        return String(label).toLowerCase().includes(query);
      };
      const items = source.filter(matches).slice(0, 8);
      if (items.length === 0) {
        setAutocomplete(null);
        return;
      }
      setAutocomplete({ kind, query, start: i, items, selected: 0 });
    },
    [scenes, characters]
  );

  const applyAutocomplete = useCallback(
    (item: SceneOption | CharacterOption) => {
      if (!autocomplete) return;
      const isScene = 'path' in item;
      const name = isScene ? (item as SceneOption).title : (item as CharacterOption).name;
      const token = `${isScene ? '@' : '#'}${name} `;
      const caret = textareaRef.current?.selectionStart ?? input.length;
      const next = input.slice(0, autocomplete.start) + token + input.slice(caret);
      setInput(next);
      setAutocomplete(null);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          const pos = autocomplete.start + token.length;
          ta.focus();
          ta.setSelectionRange(pos, pos);
        }
      });
    },
    [autocomplete, input]
  );

  // --- Отправка ----------------------------------------------------------------

  const doSend = useCallback(async () => {
    const text = input.trim();
    if (!text || streaming || !currentChat) return;
    setError(null);
    setInsertedSceneId(null);
    const mentions = extractMentions(text);
    setInput('');
    setAutocomplete(null);
    setStreaming(true);
    setStreamText('');
    try {
      await sendChatMessage({ bookId: book.id, chatId: currentChat.id, text, mentions });
    } catch (e) {
      setStreaming(false);
      setStreamText('');
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    // Сообщение пользователя уже сохранено — перечитываем историю.
    const list = await listChatMessages(currentChat.id);
    setMessages(list.filter((m) => m.role !== 'system'));
  }, [input, streaming, currentChat, book.id, extractMentions]);

  const doStop = useCallback(async () => {
    if (!currentChat) return;
    try {
      await stopChatStream(currentChat.id);
    } catch {
      /* остановка могла уже завершиться */
    }
  }, [currentChat]);

  // --- Память ------------------------------------------------------------------

  const [memoryDraft, setMemoryDraft] = useState<number | null>(null);
  useEffect(() => {
    setMemoryDraft(null);
  }, [currentChat?.id]);

  const memoryValue = memoryDraft ?? currentChat?.memoryMessages ?? 20;

  const commitMemory = useCallback(async () => {
    if (memoryDraft === null || !currentChat) return;
    try {
      const updated = await setChatMemory(currentChat.id, memoryDraft);
      setCurrentChat(updated);
      setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMemoryDraft(null);
    }
  }, [memoryDraft, currentChat]);

  // --- Действия над чатами ------------------------------------------------------

  const newChat = useCallback(async () => {
    try {
      const chat = await createChat(book.id);
      await refreshChats();
      await openChat(chat);
      setHistoryOpen(false);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [book.id, refreshChats, openChat]);

  const removeChat = useCallback(
    async (chat: ChatView) => {
      if (!window.confirm(`Удалить чат «${chat.title}» вместе с историей?`)) return;
      try {
        await deleteChat(chat.id);
        const list = await refreshChats();
        if (currentChatRef.current?.id === chat.id) {
          if (list.length > 0) await openChat(list[0]);
          else {
            const chat2 = await createChat(book.id);
            await openChat(chat2);
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [book.id, refreshChats, openChat]
  );

  const clearHistory = useCallback(async () => {
    if (!window.confirm('Удалить все чаты и историю этой книги?')) return;
    try {
      await clearBookHistory(book.id);
      const list = await refreshChats();
      const chat = await createChat(book.id);
      await openChat(chat);
      setHistoryOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [book.id, refreshChats, openChat]);

  const renameCurrent = useCallback(async () => {
    if (!currentChat) return;
    const title = window.prompt('Название чата', currentChat.title);
    if (title === null) return;
    try {
      const updated = await renameChat(currentChat.id, title);
      setCurrentChat(updated);
      await refreshChats();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [currentChat, refreshChats]);

  // --- Вставка в сцену -----------------------------------------------------------

  const insertMessage = useCallback(
    async (sceneId: number, text: string) => {
      try {
        await insertTextIntoScene(sceneId, text);
        setInsertedSceneId(sceneId);
        setInsertFor(null);
        const rs = await getRagStatus();
        setRagStatus(rs);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    []
  );

  const doReindex = useCallback(async () => {
    setReindexing(true);
    setError(null);
    try {
      await ragReindex(book.id);
      setRagStatus(await getRagStatus());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setReindexing(false);
    }
  }, [book.id]);

  const hideHints = useCallback(() => {
    setHintsHidden(true);
    try {
      localStorage.setItem(HINTS_KEY, 'hidden');
    } catch {
      /* localStorage может быть недоступен */
    }
  }, []);

  const visibleScenes = useMemo(() => scenes, [scenes]);

  // --- Рендер ---------------------------------------------------------------------

  return (
    <aside className="chat" aria-label="ИИ-чат книги">
      <div className="chat__header">
        <div className="chat__header-top">
          <button
            type="button"
            className="chat__title"
            title="Переименовать чат"
            onClick={() => void renameCurrent()}
          >
            {currentChat?.title || 'Новый чат'}
          </button>
          <div className="row">
            <button type="button" className="btn btn--small btn--ghost" onClick={() => void newChat()}>
              Новый чат
            </button>
            <button
              type="button"
              className={`btn btn--small btn--ghost${historyOpen ? ' btn--accent' : ''}`}
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
            >
              История
            </button>
            <button
              type="button"
              className="btn btn--small btn--ghost"
              onClick={() => setConnOpen(true)}
              title="Подключение к ИИ: провайдер, ключ, модели"
            >
              Подключение
            </button>
          </div>
        </div>

        {historyOpen && (
          <div className="chat__history">
            {chats.length === 0 && <p className="chat__history-empty">Чатов пока нет.</p>}
            {chats.map((c) => (
              <div
                key={c.id}
                className={`chat__history-item${currentChat?.id === c.id ? ' chat__history-item--active' : ''}`}
              >
                <button
                  type="button"
                  className="chat__history-title"
                  onClick={() => {
                    void openChat(c);
                    setHistoryOpen(false);
                  }}
                >
                  <span className="chat__history-name" title={c.title}>
                    {c.title}
                  </span>
                  <span className="chat__history-count">{c.messageCount}</span>
                </button>
                <button
                  type="button"
                  className="chat__history-delete"
                  title="Удалить чат"
                  onClick={() => void removeChat(c)}
                >
                  ×
                </button>
              </div>
            ))}
            {chats.length > 0 && (
              <button type="button" className="btn btn--small btn--danger-ghost" onClick={() => void clearHistory()}>
                Очистить историю
              </button>
            )}
          </div>
        )}

        <div className="chat__controls">
          <label className="chat__memory" title="Сколько последних сообщений чата передаётся модели">
            <span>Память: {memoryValue}</span>
            <input
              type="range"
              min={10}
              max={50}
              step={1}
              value={memoryValue}
              onChange={(e) => setMemoryDraft(Number(e.target.value))}
              onPointerUp={() => void commitMemory()}
              onKeyUp={() => void commitMemory()}
              onBlur={() => void commitMemory()}
            />
          </label>
          {contextInfo?.estimatedTokens != null && (
            <span className="badge badge--small" title="Оценка размера контекста последнего запроса">
              Контекст ~{contextInfo.estimatedTokens} ток.
            </span>
          )}
          {contextInfo?.ragUsed && (
            <span className="badge badge--small" title="В контекст добавлены найденные по RAG фрагменты">
              RAG
            </span>
          )}
          <button
            type="button"
            className="chat__rag"
            title={
              ragStatus
                ? ragStatus.available
                  ? `RAG-индекс: ${ragStatus.scenes} сцен, ${ragStatus.chunks} фрагментов. Нажмите, чтобы переиндексировать книгу.`
                  : `RAG недоступен: ${ragStatus.error || 'индекс не создан'}`
                : 'RAG-статус'
            }
            onClick={() => void doReindex()}
            disabled={reindexing || !ragStatus?.available}
          >
            {reindexing ? 'Индекс…' : ragStatus?.available ? `RAG: ${ragStatus.chunks}` : 'RAG —'}
          </button>
        </div>
      </div>

      {!hintsHidden && (
        <div className="chat__hints">
          <div className="chat__hints-list">
            {HINTS.map((h) => (
              <p key={h} className="chat__hint">
                {h}
              </p>
            ))}
          </div>
          <button type="button" className="chat__hints-close" title="Скрыть подсказки" onClick={hideHints}>
            ×
          </button>
        </div>
      )}

      <div className="chat__messages" ref={messagesRef}>
        {messages.length === 0 && !streaming && (
          <p className="chat__empty">
            Начните диалог о книге: спросите сюжет, попросите идею сцены или черновик текста.
          </p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`chat-msg chat-msg--${m.role}`}>
            <div className="chat-msg__bubble">{renderContent(m.content)}</div>
            <div className="chat-msg__meta">
              {m.role === 'assistant' && m.model && <span>{m.model}</span>}
              {m.promptTokens != null && <span>вход: {m.promptTokens}</span>}
              {m.completionTokens != null && <span>выход: {m.completionTokens}</span>}
              {m.role === 'assistant' && (
                <button
                  type="button"
                  className="btn btn--small btn--ghost"
                  onClick={() => setInsertFor(m)}
                  title="Вставить этот ответ в сцену книги"
                >
                  Вставить в сцену
                </button>
              )}
            </div>
          </div>
        ))}
        {streaming && (
          <div className="chat-msg chat-msg--assistant">
            <div className="chat-msg__bubble chat-msg__bubble--stream">
              {renderContent(streamText)}
              <span className="chat__caret" aria-hidden="true" />
            </div>
          </div>
        )}
        {insertedSceneId != null && (
          <div className="banner banner--ok chat__inserted">
            Текст вставлен в сцену.{' '}
            {onOpenScene && (
              <button type="button" className="btn btn--small btn--ghost" onClick={() => onOpenScene(insertedSceneId)}>
                Открыть сцену
              </button>
            )}
          </div>
        )}
        {error && <p className="status-err chat__error">{error}</p>}
      </div>

      <div className="chat__composer">
        {autocomplete && autocomplete.items.length > 0 && (
          <div className="chat__autocomplete" role="listbox" aria-label="Упоминания">
            {autocomplete.items.map((it, idx) => {
              const isScene = 'path' in it;
              const label = isScene ? (it as SceneOption).title : (it as CharacterOption).name;
              const sub = isScene
                ? (it as SceneOption).path
                : (it as CharacterOption).series
                  ? 'персонаж серии'
                  : 'персонаж';
              return (
                <button
                  key={`${it.id}`}
                  type="button"
                  role="option"
                  aria-selected={idx === autocomplete.selected}
                  className={`chat__autocomplete-item${idx === autocomplete.selected ? ' chat__autocomplete-item--active' : ''}`}
                  onMouseEnter={() => setAutocomplete((a) => (a ? { ...a, selected: idx } : a))}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyAutocomplete(it);
                  }}
                >
                  <span className="chat__autocomplete-mark">{isScene ? '@сцена' : '#персонаж'}</span>
                  <span className="chat__autocomplete-label">{label}</span>
                  <span className="chat__autocomplete-sub">{sub}</span>
                </button>
              );
            })}
          </div>
        )}
        <textarea
          ref={textareaRef}
          className="chat__input input"
          rows={3}
          placeholder="Сообщение книге… (@сцена, #персонаж — для уточнения контекста)"
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            updateAutocomplete(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onKeyDown={(e) => {
            if (autocomplete && autocomplete.items.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setAutocomplete((a) => (a ? { ...a, selected: (a.selected + 1) % a.items.length } : a));
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setAutocomplete((a) =>
                  a ? { ...a, selected: (a.selected - 1 + a.items.length) % a.items.length } : a
                );
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                applyAutocomplete(autocomplete.items[autocomplete.selected]);
                return;
              }
              if (e.key === 'Escape') {
                setAutocomplete(null);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void doSend();
            }
          }}
          onClick={(e) => updateAutocomplete(input, e.currentTarget.selectionStart ?? input.length)}
        />
        <div className="row row--end chat__composer-actions">
          {streaming ? (
            <button type="button" className="btn btn--small btn--danger" onClick={() => void doStop()}>
              Остановить
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--small btn--accent"
              onClick={() => void doSend()}
              disabled={!input.trim()}
            >
              Отправить
            </button>
          )}
        </div>
      </div>

      {connOpen && <ConnectionDialog onClose={() => setConnOpen(false)} />}

      {insertFor && (
        <SceneInsertDialog
          scenes={visibleScenes}
          onClose={() => setInsertFor(null)}
          onInsert={(sceneId) => void insertMessage(sceneId, insertFor.content)}
        />
      )}
    </aside>
  );
}

/** Подсветка упоминаний @сцена / #персонаж в тексте сообщения. */
function renderContent(text: string) {
  const parts = text.split(/(@[^\s@]+|#[^\s#]+)/g);
  return parts.map((part, i) =>
    /^[@#]/.test(part) ? (
      <span key={i} className="chat-msg__mention">
        {part}
      </span>
    ) : (
      <span key={i} style={{ whiteSpace: 'pre-wrap' }}>
        {part}
      </span>
    )
  );
}

/** Диалог выбора сцены для вставки ответа чата. */
function SceneInsertDialog({
  scenes,
  onClose,
  onInsert
}: {
  scenes: SceneOption[];
  onClose: () => void;
  onInsert: (sceneId: number) => void;
}) {
  const [query, setQuery] = useState('');
  const filtered = scenes.filter(
    (s) => !query || s.title.toLowerCase().includes(query.toLowerCase()) || s.path.toLowerCase().includes(query.toLowerCase())
  );
  return (
    <Dialog title="Вставить в сцену" onClose={onClose} wide>
      <input
        className="input"
        placeholder="Поиск сцены…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoFocus
      />
      <div className="scene-insert__list">
        {filtered.length === 0 && <p className="chat__history-empty">Сцены не найдены.</p>}
        {filtered.map((s) => (
          <button key={s.id} type="button" className="scene-insert__item" onClick={() => onInsert(s.id)}>
            <span className="scene-insert__title">{s.title}</span>
            <span className="scene-insert__path">{s.path}</span>
          </button>
        ))}
      </div>
      <div className="row row--end">
        <button type="button" className="btn" onClick={onClose}>
          Отмена
        </button>
      </div>
    </Dialog>
  );
}