#!/usr/bin/env node
/**
 * Eval do vigia do extrato + chave estável. Os 4 casos plantados no gerador vêm de incidentes reais
 * da versão em produção, em que a gestora mexeu no extrato depois de publicado:
 *   editado (valor e depois data) · duplicata lançada e removida · removido e relançado (id novo) · retroativo
 * Camada A: diffLedger (puro). Camada B: replay completo do sync na PMS fake.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replay } from '../src/sync.js';
import { emptyStore } from '../src/lib/store.js';
import { diffLedger, removeOrphan } from '../src/lib/ledger-watch.js';
import { inProcessPms } from '../src/pms/client.js';
import { check, summarize, printReport, isMain } from './harness.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/pms/changes.json'), 'utf-8')).cases;

function unit(res) {
  const T = (id, item, date, amount, extra = {}) => ({ id, source_item_id: item, date, amount, description: 'Honorários contador', type: 'debit', source: 'sync', is_manual: false, ...extra });
  const I = (id, date, value, description = 'Honorários contador') => ({ id, type: 'debit', date, value, description });
  let d = diffLedger([I('a', '2026-08-16', 334.5)], [T(1, 'a', '2026-08-16', 320)]);
  check(res, 'A edição de valor → edited (não missing)', d.edited.length === 1 && d.missing.length === 0 && d.edited[0].changes.amount.to === 334.5);
  d = diffLedger([I('a', '2026-08-19', 320)], [T(1, 'a', '2026-08-16', 320)]);
  check(res, 'A edição de data → edited', d.edited.length === 1 && d.edited[0].changes.date.to === '2026-08-19');
  d = diffLedger([], [T(1, 'a', '2026-08-16', 320)]);
  check(res, 'A item sumiu da PMS → orphaned (nunca apaga sozinho)', d.orphaned.length === 1);
  d = diffLedger([I('b', '2026-09-09', 154.01)], [T(1, 'a', '2026-09-09', 154.01)]);
  check(res, 'A removido e relançado (id novo, mesmos dados) → readded', d.readded.length === 1 && d.orphaned.length === 0 && d.missing.length === 0);
  d = diffLedger([I('a', '2026-09-30', 20000), I('b', '2026-09-30', 20000)], [T(1, 'a', '2026-09-30', 20000)]);
  check(res, 'A dois itens iguais com ids diferentes → o 2º é missing (não confunde)', d.missing.length === 1 && d.missing[0].id === 'b');
  d = diffLedger([I('a', '2026-08-16', 320)], [T(1, 'a', '2026-08-16', 320), { id: 2, source_item_id: null, date: '2026-08-16', amount: 99, type: 'debit', source: 'agent', is_manual: true, description: 'manual' }]);
  check(res, 'A lançamento manual nunca é órfão', d.orphaned.length === 0);
}

export async function run({ replayOpts = {} } = {}) {
  const res = [];
  unit(res);
  const { store, stats } = await replay({ store: emptyStore(), ...replayOpts });
  const byItem = (id) => store.transactions.filter((t) => t.source_item_id === id);
  const statements = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/pms/statements.json'), 'utf-8'));
  const orig = Object.values(statements).flatMap((v) => v.debits).find((x) => x.id === CASES.edited);

  const ed = byItem(CASES.edited);
  check(res, 'B editado: continua 1 transação só', ed.length === 1, `${ed.length} transações`);
  check(res, 'B editado: valor e data atualizados', ed[0] && ed[0].amount === 334.5 && ed[0].date !== orig.date, ed[0] ? `${ed[0].amount} ${ed[0].date}` : '');
  check(res, 'B editado: nenhuma cópia com o valor antigo', !store.transactions.some((t) => t.description === orig.description && t.amount === orig.value && t.date === orig.date));
  const dup = byItem(CASES.duplicate_removed);
  check(res, 'B duplicata removida pela gestora → na fila de revisão', dup.length === 1 && (store.ledger_review || []).some((o) => o.id === dup[0].id));
  check(res, 'B fila de revisão tem SÓ a duplicata', (store.ledger_review || []).length === 1);
  check(res, 'B removido e relançado → religado ao id novo (1 transação)', byItem(CASES.removed_and_readded.new).length === 1 && byItem(CASES.removed_and_readded.old).length === 0);
  check(res, 'B retroativo em mês fechado → entrou no banco', byItem(CASES.retroactive).length === 1);
  const sync = store.transactions.filter((t) => t.source === 'sync');
  check(res, 'B nenhum item da PMS em 2 transações', new Set(sync.map((t) => t.source_item_id)).size === sync.length);
  check(res, 'B toda edição/religação auditada', ['update', 'relink'].every((a) => store.audit_log.some((x) => x.action === a)));

  if (dup[0]) {
    const p = removeOrphan(store, { transaction_id: dup[0].id, reason: 'gestora removeu a duplicata da PMS' });
    check(res, 'B remover órfão sem confirmed → só prévia', p.status === 'pending_confirmation' && store.transactions.some((t) => t.id === dup[0].id));
    const q = removeOrphan(store, { transaction_id: sync.find((t) => t.id !== dup[0].id).id, reason: 'x', confirmed: true });
    check(res, 'B não remove o que não está na fila do vigia', q.status === 'rejected');
  }
  return summarize('vigia do extrato (chave estável)', res);
}

/** Sabotagens: cada uma reproduz um jeito real de errar. Todas têm de reprovar. */
const noIds = () => {
  const pms = inProcessPms();
  const strip = (st) => ({ debits: st.debits.map(({ id, ...x }) => x), credits: st.credits.map(({ id, ...x }) => x) });
  return { ...pms, statement: async (a) => strip(await pms.statement(a)) };
};
export const sabotaged = {
  'sem vigia (sync só insere, 2 meses)': { replayOpts: { ledgerWatch: false } },
  'sem id estável (chave data+descrição+valor)': { replayOpts: { ledgerWatch: false, pms: noIds() } },
};

if (isMain(import.meta.url)) process.exit(printReport(await run()) ? 0 : 1);
