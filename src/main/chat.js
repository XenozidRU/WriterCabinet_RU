'use strict';
// ============================================================================
// Репозиторий чатов книги (WP5, ТЗ 5.1.10): чаты, сообщения, память (слайдер
// 10–50), история. Таблицы: chat, message. Каскады обеспечивает схема.
// ============================================================================

let dbh = null;

function configure({ db }) {
  dbh = db;
}

function requireReady() {
  if (!dbh) throw new Error('chat: не настроен (configure не вызван)');
}

function parseMentions(json) {
  try {
    const arr = JSON.parse(json || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function messageRow(r) {
  return {
    id: r.id,
    chatId: r.chat_id,
    role: r.role,
    content: r.content,
    mentions: parseMentions(r.mentions_json),
    model: r.model,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    cost: r.cost,
    createdAt: r.created_at
  };
}

/** Список чатов книги: заголовок, память, счётчик сообщений, время последней. */
function listChats(bookId) {
  requireReady();
  return dbh
    .prepare(
      `SELECT c.id, c.title, c.memory_messages, c.created_at,
              COUNT(m.id) AS message_count,
              MAX(m.id) AS last_message_id
         FROM chat c
         LEFT JOIN message m ON m.chat_id = c.id
        WHERE c.book_id = ?
        GROUP BY c.id
        ORDER BY COALESCE(MAX(m.id), 0) DESC, c.id DESC`
    )
    .all(Number(bookId))
    .map((r) => ({
      id: r.id,
      title: r.title,
      memoryMessages: r.memory_messages,
      createdAt: r.created_at,
      messageCount: r.message_count,
      lastMessageId: r.last_message_id
    }));
}

function getChat(id) {
  requireReady();
  const r = dbh.prepare('SELECT * FROM chat WHERE id = ?').get(Number(id));
  if (!r) throw new Error('Чат не найден');
  return { id: r.id, bookId: r.book_id, title: r.title, memoryMessages: r.memory_messages, createdAt: r.created_at };
}

function createChat(bookId) {
  requireReady();
  const info = dbh.prepare('INSERT INTO chat (book_id) VALUES (?)').run(Number(bookId));
  return getChat(info.lastInsertRowid);
}

function renameChat(id, title) {
  requireReady();
  const t = String(title || '').trim();
  if (!t) throw new Error('Пустое название чата');
  dbh.prepare('UPDATE chat SET title = ? WHERE id = ?').run(t.slice(0, 120), Number(id));
  return getChat(id);
}

/** «Очистить историю» (ТЗ 5.1.10): удаляет все чаты книги (сообщения — каскадом). */
function clearBookHistory(bookId) {
  requireReady();
  const info = dbh.prepare('DELETE FROM chat WHERE book_id = ?').run(Number(bookId));
  return { deletedChats: info.changes };
}

function deleteChat(id) {
  requireReady();
  dbh.prepare('DELETE FROM chat WHERE id = ?').run(Number(id));
}

/** Все сообщения чата в хронологическом порядке. */
function listMessages(chatId) {
  requireReady();
  return dbh
    .prepare('SELECT * FROM message WHERE chat_id = ? ORDER BY id')
    .all(Number(chatId))
    .map(messageRow);
}

/**
 * Добавить сообщение.
 * @param {object} o {chatId, role: user|assistant|system, content, mentions?, model?, promptTokens?, completionTokens?, cost?}
 */
function addMessage({ chatId, role, content, mentions, model, promptTokens, completionTokens, cost }) {
  requireReady();
  if (!['user', 'assistant', 'system'].includes(role)) throw new Error(`Недопустимая роль: ${role}`);
  const info = dbh
    .prepare(
      `INSERT INTO message (chat_id, role, content, mentions_json, model, prompt_tokens, completion_tokens, cost)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(chatId),
      role,
      String(content ?? ''),
      JSON.stringify(Array.isArray(mentions) ? mentions : []),
      model ?? null,
      promptTokens ?? null,
      completionTokens ?? null,
      cost ?? null
    );
  return messageRow(dbh.prepare('SELECT * FROM message WHERE id = ?').get(info.lastInsertRowid));
}

/** Слайдер памяти (ТЗ 5.1.10): 10–50 сообщений. */
function setMemory(chatId, messages) {
  requireReady();
  const n = Math.round(Number(messages));
  if (!Number.isFinite(n) || n < 10 || n > 50) throw new Error('Память чата: допустимо 10–50 сообщений');
  dbh.prepare('UPDATE chat SET memory_messages = ? WHERE id = ?').run(n, Number(chatId));
  return getChat(chatId);
}

/**
 * Автозаголовок чата по первому сообщению (как в аналоге): если заголовок всё
 * ещё дефолтный «Новый чат», заменяем на первые 40 знаков вопроса.
 */
function titleFromFirstMessage(chatId, text) {
  requireReady();
  const chat = getChat(chatId);
  if (chat.title !== 'Новый чат') return chat;
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  if (!t) return chat;
  const title = t.length > 40 ? `${t.slice(0, 40)}…` : t;
  dbh.prepare('UPDATE chat SET title = ? WHERE id = ?').run(title, chatId);
  return getChat(chatId);
}

module.exports = {
  configure,
  listChats,
  getChat,
  createChat,
  renameChat,
  clearBookHistory,
  deleteChat,
  listMessages,
  addMessage,
  setMemory,
  titleFromFirstMessage
};