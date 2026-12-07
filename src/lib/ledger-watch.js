/**
 * Vigia do extrato (ledger watch): compara o que está no banco com o extrato que a PMS mostra HOJE.
 *
 * Motivação (incidente real da versão em produção): o sync só olha os 2 últimos meses e só INSERE.
 * Quando a gestora mexia no extrato depois de publicado, o banco ficava errado sem ninguém notar:
 *   - lançamento editado (valor/data) virava um SEGUNDO débito, porque a chave antiga era data+descrição+valor
 *   - duplicata removida pela gestora continuava no banco, pesando no saldo
 *   - lançamento retroativo em mês fechado nunca entrava
 *
 * A correção tem duas partes:
 *   1. chave estável: cada transação guarda o id do item na PMS (`source_item_id`) e o sync casa por ele
 *      antes de qualquer heurística. Edição vira UPDATE, nunca cópia.
 *   2. este vigia: varre TODOS os meses e classifica as diferenças.
 *        missing   — está na PMS e não no banco           → o vigia insere (é dado da fonte da verdade)
 *        edited    — mesmo id, valor/data/descrição mudou  → o vigia atualiza o registro
 *        orphaned  — veio da PMS e sumiu de lá             → NÃO apaga: vai para revisão humana
 *        readded   — órfão com um item NOVO de mesmos dados → a gestora removeu e relançou: religa ao id novo
 *
 * Funções puras (`diffLedger`) + `applyLedgerDiff` com auditoria. Apagar nunca é automático.
 */
import { categorizeWithLog } from './categorizer.js';
import { uuidFrom, audit } from './store.js';
import { round2 } from './util.js';
import { transactionExternalId } from './dedup.js';

const cents = (v) => Math.round(Math.abs(Number(v)) * 100);
const fromPms = (t) => t.source === 'sync' && !t.is_manual;

/** PURO. pmsItems: [{id, type, date, description, value}] (extrato atual, todos os meses) · transactions: store. */
export function diffLedger(pmsItems, transactions) {
  const byId = new Map(pmsItems.map((x) => [x.id, x]));
  const linked = new Map(transactions.filter((t) => t.source_item_id).map((t) => [t.source_item_id, t]));
  const missing = [], edited = [], orphaned = [], readded = [];

  for (const x of pmsItems) {
    const t = linked.get(x.id);
    if (!t) { missing.push(x); continue; }
    const changes = {};
    if (cents(t.amount) !== cents(x.value)) changes.amount = { from: t.amount, to: round2(x.value) };
    if (t.date !== x.date) changes.date = { from: t.date, to: x.date };
    if (t.description !== x.description) changes.description = { from: t.description, to: x.description };
    if (Object.keys(changes).length) edited.push({ transaction_id: t.id, item: x, changes });
  }
  for (const t of transactions) {
    if (!fromPms(t) || !t.source_item_id || byId.has(t.source_item_id)) continue;
    // removido e relançado: existe um item "faltando" com o mesmo tipo, data e valor → é o mesmo lançamento
    const i = missing.findIndex((x) => x.type === t.type && x.date === t.date && cents(x.value) === cents(t.amount));
    if (i >= 0) { readded.push({ transaction_id: t.id, old_item_id: t.source_item_id, item: missing[i] }); missing.splice(i, 1); }
    else orphaned.push(t);
  }
  return { missing, edited, orphaned, readded };
}

/** Aplica o diff no store (insere faltantes, atualiza edições, religa relançados). Órfãos só são reportados. */
export function applyLedgerDiff(store, diff, { at, source = 'ledger-watch' } = {}) {
  for (const x of diff.missing) {
    const id = uuidFrom(`tx:item:${x.id}`);
    const category = x.type === 'credit' ? 'revenue' : categorizeWithLog(store, x.description, id).category;
    store.transactions.push({ id, source_item_id: x.id, external_id: transactionExternalId({ type: x.type, date: x.date, description: x.description, amount: x.value }), date: x.date, description: x.description, amount: round2(x.value), type: x.type, category, source: 'sync', is_manual: false, reimbursement_status: null, created_at: at });
    audit(store, { table: 'transactions', record_id: id, action: 'insert', new_data: { source_item_id: x.id, reason: 'faltava no banco (retroativo ou fora da janela do sync)' }, source, at });
  }
  for (const e of diff.edited) {
    const t = store.transactions.find((y) => y.id === e.transaction_id);
    const old = { amount: t.amount, date: t.date, description: t.description };
    Object.assign(t, { amount: round2(e.item.value), date: e.item.date, description: e.item.description,
      external_id: transactionExternalId({ type: t.type, date: e.item.date, description: e.item.description, amount: e.item.value }) });
    audit(store, { table: 'transactions', record_id: t.id, action: 'update', old_data: old, new_data: { ...e.changes, reason: 'gestora editou o lançamento na PMS' }, source, at });
  }
  for (const r of diff.readded) {
    const t = store.transactions.find((y) => y.id === r.transaction_id);
    t.source_item_id = r.item.id;
    audit(store, { table: 'transactions', record_id: t.id, action: 'relink', old_data: { source_item_id: r.old_item_id }, new_data: { source_item_id: r.item.id, reason: 'gestora removeu e relançou o mesmo lançamento' }, source, at });
  }
  return { inserted: diff.missing.length, updated: diff.edited.length, relinked: diff.readded.length, needs_review: diff.orphaned.map((t) => ({ id: t.id, date: t.date, description: t.description, amount: t.amount, type: t.type })) };
}

/** Lê o extrato inteiro da PMS numa data (todos os meses). */
export async function fetchAllItems(pms, months, asOf) {
  const out = [];
  for (const month of months) {
    const st = await pms.statement({ month, asOf });
    for (const [type, list] of [['debit', st.debits], ['credit', st.credits]]) for (const x of list) if (x.date < asOf) out.push({ ...x, type });
  }
  // o mesmo item pode aparecer em dois extratos (repetição): fica um só
  return [...new Map(out.map((x) => [x.id, x])).values()];
}

/**
 * Remove do banco um lançamento que a gestora tirou da PMS (órfão). Nunca é automático: sem
 * `confirmed: true` devolve só a prévia. O registro inteiro vai para o audit_log (dá para restaurar).
 */
export function removeOrphan(store, { transaction_id, reason, confirmed = false }, { at, source = 'agent' } = {}) {
  const t = store.transactions.find((x) => x.id === transaction_id);
  if (!t) return { status: 'rejected', errors: ['lançamento não encontrado'] };
  const pending = (store.ledger_review || []).some((o) => o.id === transaction_id);
  if (!pending) return { status: 'rejected', errors: ['não está na fila de revisão do vigia: só órfãos confirmados pelo vigia podem ser removidos por aqui'] };
  if (!reason || !String(reason).trim()) return { status: 'rejected', errors: ['reason é obrigatório'] };
  if (confirmed !== true) return { status: 'pending_confirmation', would_delete: { id: t.id, date: t.date, description: t.description, amount: t.amount, type: t.type }, reason };
  store.transactions = store.transactions.filter((x) => x.id !== transaction_id);
  store.ledger_review = store.ledger_review.filter((o) => o.id !== transaction_id);
  audit(store, { table: 'transactions', record_id: t.id, action: 'delete', old_data: t, new_data: { reason }, source, at });
  return { status: 'deleted', deleted: { id: t.id, date: t.date, description: t.description, amount: t.amount } };
}
