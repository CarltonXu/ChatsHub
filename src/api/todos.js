'use strict';

const TODO_STATUSES = ['open', 'in_progress', 'done', 'all'];
const TODO_PROVIDERS = ['wechat', 'whatsapp', 'all'];
const todoError = (message, status = 400) => Object.assign(new Error(message), { status });
const TODO_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: TODO_STATUSES, default: 'open' },
    since: { type: 'number', minimum: 0, maximum: 253402300799, default: 0, description: '严格大于该更新时间，Unix 秒，可带毫秒小数' },
    days: { type: 'integer', minimum: 1, maximum: 365, default: 7 },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    offset: { type: 'integer', minimum: 0, maximum: 100000, default: 0 },
    provider: { type: 'string', enum: TODO_PROVIDERS, default: 'all' },
  },
  additionalProperties: false,
};

function todoOptions(input = {}, query = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw todoError('invalid_query');
  if (Object.keys(input).some((key) => !Object.hasOwn(TODO_INPUT_SCHEMA.properties, key))) throw todoError('unknown_parameter');
  const options = {};
  for (const [key, schema] of Object.entries(TODO_INPUT_SCHEMA.properties)) {
    let value = Object.hasOwn(input, key) ? input[key] : schema.default;
    if (query && typeof value === 'string' && schema.type !== 'string' && /^\d+(?:\.\d{1,3})?$/.test(value)) value = Number(value);
    if (schema.enum ? !schema.enum.includes(value) : !Number.isFinite(value) || value < schema.minimum || value > schema.maximum
      || (schema.type === 'integer' && !Number.isSafeInteger(value)) || (key === 'since' && Number(value.toFixed(3)) !== value)) throw todoError('invalid_query');
    options[key] = value;
  }
  return options;
}

const todoId = (id) => `todo_${Buffer.from(id, 'utf8').toString('base64url')}`;

function internalTodoId(value) {
  if (typeof value !== 'string' || !/^todo_[\w-]{1,684}$/.test(value)) throw todoError('invalid_todo_id');
  const id = Buffer.from(value.slice(5), 'base64url').toString('utf8');
  if (!id || /[\x00-\x1f]/.test(id) || todoId(id) !== value) throw todoError('invalid_todo_id');
  return id;
}

function publicTodo(row, sourceFor) {
  const payload = row.payload || {};
  const due = typeof payload.dueIso === 'string' ? Date.parse(payload.dueIso) : NaN;
  const status = row.status === 'pending' ? 'open' : ['auto_resolved', 'dismissed'].includes(row.status) ? 'done' : 'in_progress';
  return {
    id: todoId(row.id), title: row.title, summary: row.summary, status,
    priority: [1, 2, 3].includes(payload.priority) ? payload.priority : 2,
    assignee: typeof payload.assignee === 'string' && payload.assignee.trim() ? payload.assignee.trim() : null,
    dueAt: Number.isFinite(due) ? Math.floor(due / 1000) : null,
    createdAt: row.createdAt / 1000, updatedAt: row.updatedAt / 1000,
    category: ['mention', 'todo', 'document', 'quote'].includes(payload.category) ? payload.category : 'todo',
    sources: row.evidence.map((proof) => ({
      provider: proof.provider, sourceId: sourceFor(proof).id, chatId: proof.chatId, chatName: proof.chatName || '',
      messageId: proof.id, timestamp: proof.timestamp, senderName: proof.sender || '',
    })),
  };
}

module.exports = { TODO_INPUT_SCHEMA, TODO_PROVIDERS, todoOptions, todoError, internalTodoId, publicTodo };
