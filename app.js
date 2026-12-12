import {
  getAll,
  getKV,
  setKV,
  putItem,
  putMany,
  deleteItem,
  clearAllData,
  exportDatabase,
  importDatabase
} from './db.js';

const APP_VERSION = 'v10';
const THEME_KEY = 'financa_minimal_theme';
let swRegistration = null;

async function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  const hadController = !!navigator.serviceWorker.controller;
  let refreshing = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || refreshing) return;
    if (document.querySelector('.modal-backdrop.open')) {
      showToast('Nova versão instalada! Recarregando...');
      setTimeout(() => {
        refreshing = true;
        window.location.reload();
      }, 1200);
      return;
    }
    refreshing = true;
    window.location.reload();
  });

  try {
    swRegistration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });

    if (swRegistration.waiting) {
      swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
    }

    swRegistration.addEventListener('updatefound', () => {
      const installing = swRegistration.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          installing.postMessage({ type: 'SKIP_WAITING' });
        }
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        swRegistration?.update().catch(() => {});
      }
    });
  } catch {
    // Ambiente sem HTTPS/localhost
  }
}

const state = {
  cards: [],
  transactions: [],
  recurring: [],
  recurringPaid: {},
  cardPaidInvoices: {}
};

function getNow() {
  return new Date();
}

const initialNow = getNow();
let viewYear = initialNow.getFullYear();
let viewMonth = initialNow.getMonth();
let activeScreen = 'overview'; // 'overview' | 'transactions' | 'cards'
let txFilter = 'all';
let txStatusFilter = 'all'; // 'all' | 'pending' | 'paid'
let txSearch = '';
let selectedCardId = 'all';
let currentFormType = 'bill';
let selectedCardColor = '#171717';
let editingRecurringDay = null;
let toastTimer = null;

const instSelect = document.getElementById('entryInstallments');
for (let i = 1; i <= 24; i++) {
  const opt = document.createElement('option');
  opt.value = i;
  opt.textContent = i === 1 ? '1x (À vista)' : `${i}x`;
  instSelect.appendChild(opt);
}

// Utilitários
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function formatBRL(val) {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val || 0);
}

function getMonthKey(year, month) {
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

function formatMonthLabel(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
}

function formatMonthShort(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' });
}

function formatMonthTitleShort(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const raw = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' });
  const clean = raw.replace(/\./g, '').replace(/\s+de\s+/i, '/').replace(/\s+/g, '/');
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function addMonths(year, month, offset) {
  const total = year * 12 + month + offset;
  return {
    year: Math.floor(total / 12),
    month: ((total % 12) + 12) % 12
  };
}

function addMonthsKey(monthKey, offset) {
  const [y, m] = monthKey.split('-').map(Number);
  const res = addMonths(y, m - 1, offset);
  return getMonthKey(res.year, res.month);
}

function addDaysISO(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function diffDaysISO(fromISO, toISO) {
  const [y1, m1, d1] = fromISO.split('-').map(Number);
  const [y2, m2, d2] = toISO.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

function formatDateBR(dateStr) {
  const [, m, d] = dateStr.split('-');
  return `${d}/${m}`;
}

function todayISO() {
  const now = getNow();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function clampedDate(year, month, day) {
  const maxDay = new Date(year, month + 1, 0).getDate();
  const safeDay = Math.min(Math.max(1, day), maxDay);
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(safeDay).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
}

// Regras de Cartão e Ciclo de Fatura
function normalizeCard(card) {
  const dueDay = Number(card?.dueDay) || 10;
  const closingDay = Number(card?.closingDay) || (dueDay > 7 ? dueDay - 7 : 28);
  return {
    id: card?.id || 'removed',
    name: card?.name || 'Cartão',
    limit: Number(card?.limit) || 0,
    dueDay,
    closingDay,
    color: card?.color || '#71717a'
  };
}

function getCardById(cardId) {
  const found = state.cards.find((c) => c.id === cardId) || state.cards[0];
  return normalizeCard(found);
}

function isInvoicePaid(cardId, mKey) {
  const val = state.cardPaidInvoices[`${cardId}_${mKey}`];
  return Boolean(val === true || (val && val.paid));
}

function getInvoicePaidDate(cardId, mKey) {
  const val = state.cardPaidInvoices[`${cardId}_${mKey}`];
  return val && typeof val === 'object' ? val.paidAt : null;
}

function getInvoiceWindow(dueYear, dueMonth, rawCard) {
  const card = normalizeCard(rawCard);
  const { closingDay, dueDay } = card;

  const closeRef = dueDay > closingDay
    ? { year: dueYear, month: dueMonth }
    : addMonths(dueYear, dueMonth, -1);

  const prevCloseRef = addMonths(closeRef.year, closeRef.month, -1);
  const closingDate = clampedDate(closeRef.year, closeRef.month, closingDay);
  const prevClosingDate = clampedDate(prevCloseRef.year, prevCloseRef.month, closingDay);
  const startDate = addDaysISO(prevClosingDate, 1);
  const dueDate = clampedDate(dueYear, dueMonth, dueDay);
  const bestBuyDay = closingDay >= 31 ? 1 : closingDay + 1;
  const bestBuyDate = clampedDate(closeRef.year, closeRef.month, bestBuyDay);

  return { startDate, closingDate, dueDate, closingDay, dueDay, bestBuyDay, bestBuyDate };
}

function getInvoiceMonthForPurchase(purchaseDateStr, rawCard) {
  const card = normalizeCard(rawCard);
  const [y, m, d] = purchaseDateStr.split('-').map(Number);
  const maxDayInMonth = new Date(y, m, 0).getDate();
  const effectiveClosing = Math.min(card.closingDay, maxDayInMonth);

  const closeOffset = d > effectiveClosing ? 1 : 0;
  const dueOffset = card.dueDay > card.closingDay ? 0 : 1;

  const target = addMonths(y, m - 1, closeOffset + dueOffset);
  return getMonthKey(target.year, target.month);
}

function getTransactionInvoiceMonth(tx) {
  const card = getCardById(tx.cardId);
  const baseDate = tx.purchaseDate || tx.date;
  const baseInvMonth = getInvoiceMonthForPurchase(baseDate, card);
  const offset = Number(tx.installmentIndex) || 0;
  return offset === 0 ? baseInvMonth : addMonthsKey(baseInvMonth, offset);
}

function getInvoiceStatus(card, dueYear, dueMonth, totalAmount) {
  const mKey = getMonthKey(dueYear, dueMonth);
  const win = getInvoiceWindow(dueYear, dueMonth, card);
  const paid = isInvoicePaid(card.id, mKey);
  const todayStr = todayISO();

  const isClosed = todayStr >= win.closingDate;
  const isOpen = todayStr >= win.startDate && todayStr < win.closingDate;
  const isOverdue = !paid && totalAmount > 0 && todayStr > win.dueDate;

  let cycleCode = 'future';
  let cycleLabel = 'Futura';
  let cycleClass = 'status-future';

  if (isClosed) {
    cycleCode = 'closed';
    cycleLabel = 'Fechada';
    cycleClass = 'status-closed';
  } else if (isOpen) {
    cycleCode = 'open';
    cycleLabel = 'Aberta';
    cycleClass = 'status-open';
  }

  let payCode = 'open';
  let payLabel = 'Em aberto';
  let payClass = 'status-open';

  if (paid) {
    payCode = 'paid';
    payLabel = 'Paga';
    payClass = 'status-paid';
  } else if (isOverdue) {
    payCode = 'overdue';
    payLabel = 'Vencida';
    payClass = 'status-overdue';
  } else if (isClosed) {
    if (totalAmount > 0) {
      payCode = 'pending';
      payLabel = 'Pendente';
      payClass = 'status-pending';
    } else {
      payCode = 'empty';
      payLabel = 'Sem gastos';
      payClass = 'status-future';
    }
  } else if (cycleCode === 'future') {
    payCode = 'future';
    payLabel = totalAmount > 0 ? 'Prevista' : 'Sem gastos';
    payClass = 'status-future';
  }

  let shortLabel = cycleLabel;
  if (paid) shortLabel = `${cycleLabel} • Paga`;
  else if (isOverdue) shortLabel = `${cycleLabel} • Vencida`;
  else if (isClosed && totalAmount > 0) shortLabel = `${cycleLabel} • Pendente`;

  let message = '';
  let bannerClass = payClass;

  if (paid) {
    const paidDate = getInvoicePaidDate(card.id, mKey);
    const paidPart = paidDate ? `Paga em ${formatDateBR(paidDate)}` : 'Fatura paga';
    message = isClosed
      ? `Fatura fechada em ${formatDateBR(win.closingDate)} • ${paidPart}`
      : `${cycleLabel} • ${paidPart}`;
  } else if (isOverdue) {
    message = `Fatura fechada em ${formatDateBR(win.closingDate)} • Pagamento pendente (venceu em ${formatDateBR(win.dueDate)})`;
  } else if (isClosed) {
    const closedText = todayStr === win.closingDate
      ? `Fatura fechada hoje (${formatDateBR(win.closingDate)})`
      : `Fatura fechada em ${formatDateBR(win.closingDate)}`;
    message = totalAmount > 0
      ? `${closedText} • Pagamento pendente até ${formatDateBR(win.dueDate)}`
      : `${closedText} • Sem lançamentos pendentes`;
    if (totalAmount === 0) bannerClass = 'status-closed';
  } else if (isOpen) {
    const daysLeft = diffDaysISO(todayStr, win.closingDate);
    const closeInfo = daysLeft === 1 ? 'Fecha amanhã' : `Fecha em ${daysLeft} dias`;
    message = `Fatura aberta • ${closeInfo} (${formatDateBR(win.closingDate)})`;
  } else {
    message = `Fatura futura • Ciclo de ${formatDateBR(win.startDate)} a ${formatDateBR(win.closingDate)}`;
  }

  return {
    cycleCode,
    cycleLabel,
    cycleClass,
    payCode,
    payLabel,
    payClass,
    shortLabel,
    bannerClass,
    message,
    isPaid: paid,
    win
  };
}

function getCardCommittedAmount(rawCard) {
  const card = normalizeCard(rawCard);
  const now = getNow();
  const currMonthKey = getMonthKey(now.getFullYear(), now.getMonth());
  let total = 0;

  for (const tx of state.transactions) {
    if (tx.type === 'income' || tx.paymentMethod !== 'credit_card') continue;
    if ((tx.cardId || state.cards[0]?.id) !== card.id) continue;
    const invMonth = getTransactionInvoiceMonth(tx);
    if (!isInvoicePaid(card.id, invMonth) && invMonth >= currMonthKey) {
      total += tx.amount;
    }
  }

  const monthsToCheck = [currMonthKey, addMonthsKey(currMonthKey, 1)];
  for (const mKey of monthsToCheck) {
    if (isInvoicePaid(card.id, mKey)) continue;
    const [y, m] = mKey.split('-').map(Number);
    const recItems = getCardRecurringForInvoice(card, y, m - 1);
    total += recItems.reduce((acc, r) => acc + r.amount, 0);
  }

  return total;
}

function getCardRecurringForInvoice(rawCard, dueYear, dueMonth) {
  const card = normalizeCard(rawCard);
  const win = getInvoiceWindow(dueYear, dueMonth, card);
  const mKey = getMonthKey(dueYear, dueMonth);
  const paid = isInvoicePaid(card.id, mKey);

  const [sy, sm] = win.startDate.split('-').map(Number);
  const [cy, cm] = win.closingDate.split('-').map(Number);
  const monthsToCheck = [{ year: sy, month: sm - 1 }];
  if (sy !== cy || sm !== cm) {
    monthsToCheck.push({ year: cy, month: cm - 1 });
  }

  const results = [];
  for (const r of state.recurring) {
    if (r.type === 'income' || r.paymentMethod !== 'credit_card') continue;
    if ((r.cardId || state.cards[0]?.id) !== card.id) continue;

    for (const ref of monthsToCheck) {
      const chargeMonthKey = getMonthKey(ref.year, ref.month);
      if (chargeMonthKey < r.startMonth) continue;
      if (r.endMonth && chargeMonthKey > r.endMonth) continue;

      const chargeDate = clampedDate(ref.year, ref.month, r.day);
      if (chargeDate >= win.startDate && chargeDate <= win.closingDate) {
        results.push({
          id: r.id,
          title: r.title,
          amount: r.amount,
          type: r.type,
          paymentMethod: 'credit_card',
          cardId: card.id,
          date: chargeDate,
          invoiceMonth: mKey,
          kind: 'recurring',
          isPaid: paid
        });
      }
    }
  }
  return results;
}

function getCardInvoiceTotalForMonth(card, year, month, monthItemsCache = null) {
  const items = monthItemsCache || getMonthItems(year, month);
  return items
    .filter((i) => i.type !== 'income' && i.paymentMethod === 'credit_card' && i.cardId === card.id)
    .reduce((acc, i) => acc + i.amount, 0);
}

// Tema
function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.setAttribute('data-theme', saved || (prefersDark ? 'dark' : 'light'));
}

document.getElementById('themeToggle').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(THEME_KEY, next);
});

// Banco de Dados
async function loadAllFromDB() {
  const [cards, transactions, recurring, recurringPaid, cardPaidInvoices] = await Promise.all([
    getAll('cards'),
    getAll('transactions'),
    getAll('recurring'),
    getKV('recurringPaid', {}),
    getKV('cardPaidInvoices', {})
  ]);

  state.cards = cards.map(normalizeCard);
  state.transactions = transactions;
  state.recurring = recurring;
  state.recurringPaid = recurringPaid;
  state.cardPaidInvoices = cardPaidInvoices;

  if (state.cards.length === 0) {
    const defaultCard = normalizeCard({
      id: 'card_default',
      name: 'Cartão Principal',
      limit: 3000,
      closingDay: 28,
      dueDay: 5,
      color: '#171717'
    });
    await putItem('cards', defaultCard);
    state.cards.push(defaultCard);
  }

  if (selectedCardId !== 'all' && !state.cards.some((c) => c.id === selectedCardId)) {
    selectedCardId = 'all';
  }
}

// Montar itens do mês
function getMonthItems(year, month) {
  const mKey = getMonthKey(year, month);

  const singles = state.transactions
    .filter((t) => {
      if (t.type !== 'income' && t.paymentMethod === 'credit_card') {
        return getTransactionInvoiceMonth(t) === mKey;
      }
      return t.date.startsWith(mKey);
    })
    .map((t) => {
      const isCard = t.type !== 'income' && t.paymentMethod === 'credit_card';
      const cardId = isCard ? (t.cardId || state.cards[0]?.id) : null;
      const paid = isCard ? isInvoicePaid(cardId, mKey) : !!t.paid;
      return {
        ...t,
        cardId,
        displayDate: t.purchaseDate || t.date,
        invoiceMonth: isCard ? mKey : null,
        kind: 'single',
        isPaid: paid
      };
    });

  const directRecurrings = state.recurring
    .filter((r) => {
      const isCard = r.type !== 'income' && r.paymentMethod === 'credit_card';
      if (isCard) return false;
      return mKey >= r.startMonth && (!r.endMonth || mKey <= r.endMonth);
    })
    .map((r) => ({
      id: r.id,
      title: r.title,
      amount: r.amount,
      type: r.type,
      paymentMethod: r.paymentMethod,
      cardId: null,
      date: clampedDate(year, month, r.day),
      displayDate: clampedDate(year, month, r.day),
      invoiceMonth: null,
      kind: 'recurring',
      isPaid: !!state.recurringPaid[`${r.id}_${mKey}`]
    }));

  const cardRecurrings = state.cards.flatMap((card) =>
    getCardRecurringForInvoice(card, year, month).map((r) => ({
      ...r,
      displayDate: r.date
    }))
  );

  return [...singles, ...directRecurrings, ...cardRecurrings]
    .sort((a, b) => a.displayDate.localeCompare(b.displayDate));
}

// Lista Reutilizável
function buildItemListHTML(items, emptyText = 'Nenhum lançamento neste período.') {
  if (items.length === 0) {
    return `
      <div class="empty-state">
        <p>${emptyText}</p>
        <button class="btn btn-outline btn-sm" data-empty-add>+ Nova movimentação</button>
      </div>
    `;
  }

  const todayStr = todayISO();
  const typeNames = {
    income: 'Receita',
    bill: 'Conta',
    purchase: 'Compra',
    subscription: 'Assinatura'
  };

  return `<div class="list">${items.map((item) => {
    const isIncome = item.type === 'income';
    const isCard = !isIncome && item.paymentMethod === 'credit_card';
    const card = isCard ? getCardById(item.cardId) : null;
    const dateShown = item.displayDate || item.date;
    const isLate = !isIncome && !item.isPaid && !isCard && dateShown < todayStr;
    const subBadges = [];

    subBadges.push(`<span>${isCard ? `Compra ${formatDateBR(dateShown)}` : formatDateBR(dateShown)}</span>`);
    subBadges.push(`<span class="badge">${typeNames[item.type]}</span>`);
    if (item.kind === 'recurring') subBadges.push(`<span class="badge">Mensal</span>`);
    if (item.installmentLabel) subBadges.push(`<span class="badge">${item.installmentLabel}</span>`);

    if (isIncome) {
      subBadges.push(
        item.isPaid
          ? `<span class="badge paid-badge">Recebida</span>`
          : `<span class="badge">A receber</span>`
      );
    } else {
      if (isCard && card) {
        subBadges.push(`<span class="badge"><span class="dot" style="background:${card.color}"></span>${escapeHtml(card.name)}</span>`);
      }
      if (isLate) subBadges.push(`<span class="badge late">Atrasada</span>`);
      if (isCard && item.isPaid) subBadges.push(`<span class="badge paid-badge">Fatura paga</span>`);
    }

    const leftControl = isCard
      ? `<div class="card-dot-badge" title="${escapeHtml(card.name)}"><span class="dot" style="background:${card.color}"></span></div>`
      : `<button class="check-btn ${item.isPaid ? 'checked' : ''}" data-toggle-id="${item.id}" data-kind="${item.kind}" aria-label="Alternar status">
          ${item.isPaid ? '&#10003;' : ''}
         </button>`;

    const amountText = isIncome ? `+ ${formatBRL(item.amount)}` : formatBRL(item.amount);

    return `
      <div class="item-row ${isIncome ? 'is-income' : ''} ${item.isPaid ? 'is-paid' : ''}">
        ${leftControl}
        <div class="item-info" data-edit-id="${item.id}" data-kind="${item.kind}">
          <div class="item-title">${escapeHtml(item.title)}</div>
          <div class="item-sub">${subBadges.join('')}</div>
        </div>
        <div class="item-amount ${isIncome ? 'val-green' : ''}" data-edit-id="${item.id}" data-kind="${item.kind}">${amountText}</div>
      </div>
    `;
  }).join('')}</div>`;
}

function bindListEvents(container) {
  container.querySelectorAll('[data-toggle-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePaid(btn.dataset.toggleId, btn.dataset.kind);
    });
  });

  container.querySelectorAll('[data-edit-id]').forEach((el) => {
    el.addEventListener('click', () => openEditModal(el.dataset.editId, el.dataset.kind));
  });

  container.querySelectorAll('[data-empty-add]').forEach((btn) => {
    btn.addEventListener('click', openNewModal);
  });
}

// Navegação entre Telas
function switchScreen(screen) {
  activeScreen = screen;
  const titles = {
    overview: 'Visão Geral',
    transactions: 'Movimentações',
    cards: 'Cartões'
  };
  document.getElementById('screenTitle').textContent = titles[screen];

  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.screen === screen);
  });
  document.querySelectorAll('.screen').forEach((s) => {
    s.classList.toggle('active', s.id === `screen-${screen}`);
  });

  render();
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchScreen(btn.dataset.screen));
});

// Render Principal
function render() {
  const now = getNow();
  const isCurrentMonth = viewYear === now.getFullYear() && viewMonth === now.getMonth();
  const mDate = new Date(viewYear, viewMonth, 1);

  document.getElementById('monthLabel').textContent =
    mDate.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  document.getElementById('jumpTodayBtn').style.display = isCurrentMonth ? 'none' : 'inline-flex';

  const mKey = getMonthKey(viewYear, viewMonth);
  const items = getMonthItems(viewYear, viewMonth);

  if (activeScreen === 'overview') renderOverviewScreen(items, mKey);
  else if (activeScreen === 'transactions') renderTransactionsScreen(items);
  else if (activeScreen === 'cards') renderCardsScreen(items, mKey);
}

// TELA 1: VISÃO GERAL
function renderOverviewScreen(items, mKey) {
  const container = document.getElementById('screen-overview');
  const incomeItems = items.filter((i) => i.type === 'income');
  const expenseItems = items.filter((i) => i.type !== 'income');

  const totalIncome = incomeItems.reduce((acc, i) => acc + i.amount, 0);
  const receivedIncome = incomeItems.filter((i) => i.isPaid).reduce((acc, i) => acc + i.amount, 0);
  const pendingIncome = Math.max(0, totalIncome - receivedIncome);

  const totalExpense = expenseItems.reduce((acc, i) => acc + i.amount, 0);
  const paidExpense = expenseItems.filter((i) => i.isPaid).reduce((acc, i) => acc + i.amount, 0);
  const pendingExpense = expenseItems.filter((i) => !i.isPaid).reduce((acc, i) => acc + i.amount, 0);

  const realizedBalance = receivedIncome - paidExpense;
  const projectedBalance = totalIncome - totalExpense;

  const totalFlow = totalIncome + totalExpense;
  const incPct = totalFlow > 0 ? Math.round((totalIncome / totalFlow) * 100) : 50;
  const expPct = totalFlow > 0 ? 100 - incPct : 50;

  const cardItems = expenseItems.filter((i) => i.paymentMethod === 'credit_card');
  const pendingItems = items.filter((i) => !i.isPaid && i.paymentMethod !== 'credit_card');

  const nextRef = addMonths(viewYear, viewMonth, 1);
  const nextMKey = getMonthKey(nextRef.year, nextRef.month);
  const nextMonthItems = getMonthItems(nextRef.year, nextRef.month);

  const cardSummaries = state.cards.map((card) => {
    const currUsed = cardItems
      .filter((i) => i.cardId === card.id)
      .reduce((acc, i) => acc + i.amount, 0);
    const currStatus = getInvoiceStatus(card, viewYear, viewMonth, currUsed);
    const showNextMonth = currStatus.cycleCode === 'closed' && currStatus.isPaid;

    let displayedUsed = currUsed;
    let displayedStatus = currStatus;
    let displayedMonthKey = mKey;
    let isNextMonthShown = false;

    if (showNextMonth) {
      displayedUsed = getCardInvoiceTotalForMonth(card, nextRef.year, nextRef.month, nextMonthItems);
      displayedStatus = getInvoiceStatus(card, nextRef.year, nextRef.month, displayedUsed);
      displayedMonthKey = nextMKey;
      isNextMonthShown = true;
    }

    const committed = getCardCommittedAmount(card);
    const available = Math.max(0, card.limit - committed);

    return {
      card,
      currUsed,
      currStatus,
      displayedUsed,
      displayedStatus,
      displayedMonthKey,
      isNextMonthShown,
      committed,
      available
    };
  });

  const openInvoicesCurr = cardSummaries.filter((c) => !c.currStatus.isPaid && c.currUsed > 0);
  const openInvoicesTotal = openInvoicesCurr.reduce((acc, c) => acc + c.currUsed, 0);

  const invoiceAlerts = openInvoicesCurr.filter(
    ({ currStatus }) => currStatus.payCode === 'overdue' || currStatus.payCode === 'pending'
  );

  const alertHtml = invoiceAlerts.length > 0 ? `
    <div class="alert-banner ${invoiceAlerts.some((x) => x.currStatus.payCode === 'overdue') ? 'danger' : ''}" id="invoiceAlertBanner">
      <div>
        <strong>${invoiceAlerts.length === 1 ? 'Fatura exige atenção:' : `${invoiceAlerts.length} faturas exigem atenção:`}</strong>
        ${invoiceAlerts.map((x) => `${escapeHtml(x.card.name)} (${x.currStatus.payLabel.toLowerCase()} • ${formatBRL(x.currUsed)})`).join(', ')}
      </div>
      <span style="font-weight:700; white-space:nowrap;">Ver →</span>
    </div>
  ` : '';

  const cardTilesHtml = cardSummaries.map((info) => {
    const {
      card,
      currStatus,
      displayedUsed,
      displayedStatus,
      displayedMonthKey,
      isNextMonthShown,
      committed,
      available
    } = info;

    const pct = card.limit > 0 ? Math.min(100, Math.round((committed / card.limit) * 100)) : 0;
    const monthTitle = formatMonthTitleShort(displayedMonthKey);
    const currMonthTitle = formatMonthTitleShort(mKey);

    const pillText = isNextMonthShown
      ? `Próxima Fatura: ${monthTitle} • ${displayedStatus.cycleLabel}`
      : `${displayedStatus.cycleLabel} • ${monthTitle}`;

    const secondaryLine = isNextMonthShown
      ? `Fatura atual (${currMonthTitle}) ${currStatus.cycleLabel} • ${currStatus.payLabel} • Fecha ${formatDateBR(displayedStatus.win.closingDate)} • Vence ${formatDateBR(displayedStatus.win.dueDate)}`
      : `Fecha ${formatDateBR(displayedStatus.win.closingDate)} • Vence ${formatDateBR(displayedStatus.win.dueDate)}`;

    const extraMetaHtml = card.limit > 0
      ? `
        <div class="overview-card-extra">
          <div>Limite: ${formatBRL(card.limit)} • Disp: ${formatBRL(available)}</div>
          <div>Melhor dia: ${formatDateBR(displayedStatus.win.bestBuyDate)} • Fecha ${formatDateBR(displayedStatus.win.closingDate)} • Vence ${formatDateBR(displayedStatus.win.dueDate)}</div>
        </div>
      `
      : `
        <div class="overview-card-extra">
          <div>Melhor dia: ${formatDateBR(displayedStatus.win.bestBuyDate)} • Fecha ${formatDateBR(displayedStatus.win.closingDate)} • Vence ${formatDateBR(displayedStatus.win.dueDate)}</div>
        </div>
      `;

    return `
      <div class="overview-card-tile ${isNextMonthShown ? 'is-next-invoice' : ''}" data-jump-card="${card.id}">
        <div class="overview-card-top">
          <div class="split-label">
            <span class="dot" style="background:${card.color}"></span>
            <strong class="overview-card-name">${escapeHtml(card.name)}</strong>
          </div>
          <span class="status-pill ${displayedStatus.payClass}">${pillText}</span>
        </div>

        <div class="overview-card-amount">${formatBRL(displayedUsed)}</div>

        <div class="overview-card-subline">
          ${isNextMonthShown
            ? `<strong>Fatura ${monthTitle} (${displayedStatus.cycleLabel})</strong> • ${secondaryLine}`
            : secondaryLine}
        </div>

        ${card.limit > 0 ? `
          <div class="progress-track">
            <div class="progress-fill" style="width:${pct}%; background:${card.color}"></div>
          </div>
        ` : ''}

        ${extraMetaHtml}
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="hero-card">
      <div class="hero-top-meta">
        <span class="hero-label">Saldo Atual (Realizado)</span>
        <span class="hero-projected">Previsto: <strong>${formatBRL(projectedBalance)}</strong></span>
      </div>
      <div class="hero-balance ${realizedBalance > 0 ? 'val-green' : (realizedBalance < 0 ? 'val-red' : '')}">${formatBRL(realizedBalance)}</div>

      <div class="ratio-bar">
        <div class="ratio-income" style="width:${incPct}%"></div>
        <div class="ratio-expense" style="width:${expPct}%"></div>
      </div>

      <div class="hero-split">
        <div class="split-col">
          <div class="split-label"><span class="dot" style="background:var(--green)"></span> Receitas</div>
          <div class="split-value val-green">${formatBRL(receivedIncome)}</div>
          <div class="split-sub">Previsto: ${formatBRL(totalIncome)} • A receber: ${formatBRL(pendingIncome)}</div>
        </div>
        <div class="split-col expense-highlight-col">
          <div class="split-label"><span class="dot" style="background:var(--amber)"></span> Despesas a pagar</div>
          <div class="split-value ${pendingExpense > 0 ? 'val-amber' : ''}">${formatBRL(pendingExpense)}</div>
          <div class="split-sub">Pago: ${formatBRL(paidExpense)} • Total: ${formatBRL(totalExpense)}</div>
        </div>
      </div>
    </div>

    ${alertHtml}

    <div class="mini-kpi-grid">
      <div class="mini-kpi">
        <span class="split-label">Pendências Diretas</span>
        <div class="split-value val-amber">${pendingItems.length} ${pendingItems.length === 1 ? 'item' : 'itens'}</div>
        <div class="split-sub">A pagar: ${formatBRL(pendingItems.filter((i) => i.type !== 'income').reduce((s, i) => s + i.amount, 0))}</div>
      </div>
      <div class="mini-kpi open-invoices-kpi" id="openInvoicesKpi">
        <span class="split-label">Faturas Abertas (${formatMonthShort(mKey)})</span>
        <div class="split-value ${openInvoicesTotal > 0 ? 'val-amber' : ''}">${formatBRL(openInvoicesTotal)}</div>
        <div class="split-sub">${openInvoicesCurr.length} ${openInvoicesCurr.length === 1 ? 'fatura aberta' : 'faturas abertas'}</div>
      </div>
    </div>

    <div class="section-block">
      <div class="section-header-row">
        <span class="section-title">Cartões</span>
        <button class="link-btn" id="goToCardsBtn">Ver todos →</button>
      </div>
      <div class="overview-cards-stack">${cardTilesHtml}</div>
    </div>

    <div class="section-block">
      <div class="section-header-row">
        <span class="section-title">Pendências do Mês</span>
        <button class="link-btn" id="goToTxBtn">Movimentações →</button>
      </div>
      <div id="overviewPendingList">
        ${buildItemListHTML(pendingItems, 'Tudo em dia! Nenhuma pendência direta neste mês.')}
      </div>
    </div>
  `;

  document.getElementById('invoiceAlertBanner')?.addEventListener('click', () => {
    if (invoiceAlerts.length === 1) selectedCardId = invoiceAlerts[0].card.id;
    switchScreen('cards');
  });

  document.getElementById('openInvoicesKpi')?.addEventListener('click', () => {
    selectedCardId = 'all';
    switchScreen('cards');
  });

  document.getElementById('goToCardsBtn').addEventListener('click', () => {
    selectedCardId = 'all';
    switchScreen('cards');
  });

  document.getElementById('goToTxBtn').addEventListener('click', () => switchScreen('transactions'));

  container.querySelectorAll('[data-jump-card]').forEach((el) => {
    el.addEventListener('click', () => {
      selectedCardId = el.dataset.jumpCard;
      switchScreen('cards');
    });
  });

  bindListEvents(document.getElementById('overviewPendingList'));
}

// TELA 2: MOVIMENTAÇÕES
function renderTransactionsScreen(items) {
  const container = document.getElementById('screen-transactions');

  if (!container.querySelector('#txSearchInput')) {
    container.innerHTML = `
      <div class="search-box">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input type="search" id="txSearchInput" class="search-input" placeholder="Buscar movimentação..." value="${escapeHtml(txSearch)}" />
      </div>

      <div class="filter-pills" id="txFilterPills">
        <button class="pill-btn" data-filter="all">Tudo</button>
        <button class="pill-btn" data-filter="income">Receitas</button>
        <button class="pill-btn" data-filter="bill">Contas a Pagar</button>
        <button class="pill-btn" data-filter="purchase">Compras</button>
        <button class="pill-btn" data-filter="subscription">Assinaturas</button>
      </div>

      <div class="filter-pills" id="txStatusPills">
        <button class="pill-btn" data-status="all">Todos status</button>
        <button class="pill-btn" data-status="pending">Pendentes</button>
        <button class="pill-btn" data-status="paid">Concluídos</button>
      </div>

      <div class="tx-toolbar">
        <span id="txCountLabel"></span>
        <span id="txTotalLabel"></span>
      </div>

      <div id="txListArea"></div>
    `;

    container.querySelector('#txSearchInput').addEventListener('input', (e) => {
      txSearch = e.target.value;
      updateTransactionsList(getMonthItems(viewYear, viewMonth));
    });

    container.querySelector('#txFilterPills').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      txFilter = btn.dataset.filter;
      updateTransactionsList(getMonthItems(viewYear, viewMonth));
    });

    container.querySelector('#txStatusPills').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      txStatusFilter = btn.dataset.status;
      updateTransactionsList(getMonthItems(viewYear, viewMonth));
    });
  }

  updateTransactionsList(items);
}

function updateTransactionsList(items) {
  const container = document.getElementById('screen-transactions');
  container.querySelectorAll('#txFilterPills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === txFilter);
  });
  container.querySelectorAll('#txStatusPills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.status === txStatusFilter);
  });

  const q = txSearch.trim().toLowerCase();
  const filtered = items.filter((item) => {
    const matchType = txFilter === 'all' || item.type === txFilter;
    const matchStatus =
      txStatusFilter === 'all' ||
      (txStatusFilter === 'paid' && item.isPaid) ||
      (txStatusFilter === 'pending' && !item.isPaid);
    const matchText = !q || item.title.toLowerCase().includes(q);
    return matchType && matchStatus && matchText;
  });

  const incSum = filtered.filter((i) => i.type === 'income').reduce((acc, i) => acc + i.amount, 0);
  const expSum = filtered.filter((i) => i.type !== 'income').reduce((acc, i) => acc + i.amount, 0);
  const incPaidSum = filtered.filter((i) => i.type === 'income' && i.isPaid).reduce((acc, i) => acc + i.amount, 0);
  const expPaidSum = filtered.filter((i) => i.type !== 'income' && i.isPaid).reduce((acc, i) => acc + i.amount, 0);

  const realizedNet = incPaidSum - expPaidSum;
  const projectedNet = incSum - expSum;
  const absSum = filtered.reduce((acc, i) => acc + i.amount, 0);

  document.getElementById('txCountLabel').textContent =
    `${filtered.length} ${filtered.length === 1 ? 'movimentação' : 'movimentações'}`;

  document.getElementById('txTotalLabel').textContent =
    txFilter === 'all'
      ? `Atual: ${formatBRL(realizedNet)} • Previsto: ${formatBRL(projectedNet)}`
      : `Total: ${formatBRL(absSum)}`;

  const listArea = document.getElementById('txListArea');
  listArea.innerHTML = buildItemListHTML(filtered, 'Nenhuma movimentação encontrada.');
  bindListEvents(listArea);
}

// TELA 3: CARTÕES (FATURAS)
function renderCardsScreen(items, mKey) {
  const container = document.getElementById('screen-cards');
  const cardItems = items.filter((i) => i.type !== 'income' && i.paymentMethod === 'credit_card');

  const carouselHtml = state.cards.map((card) => {
    const used = cardItems
      .filter((i) => i.cardId === card.id)
      .reduce((acc, i) => acc + i.amount, 0);
    const status = getInvoiceStatus(card, viewYear, viewMonth, used);
    const committed = getCardCommittedAmount(card);
    const pct = card.limit > 0 ? Math.min(100, Math.round((committed / card.limit) * 100)) : 0;
    const isSelected = selectedCardId === card.id;
    const isDimmed = selectedCardId !== 'all' && !isSelected;

    return `
      <div class="credit-card-visual ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}"
           style="background:${card.color};" data-select-card="${card.id}">
        <div class="cc-top">
          <span class="cc-name">${escapeHtml(card.name)}</span>
          <span class="cc-status-pill">${status.shortLabel}</span>
        </div>
        <div>
          <div class="cc-amount-label">Fatura ${formatMonthShort(mKey)}</div>
          <div class="cc-amount">${formatBRL(used)}</div>
        </div>
        <div class="cc-footer">
          ${card.limit > 0 ? `
            <div class="cc-bar-track"><div class="cc-bar-fill" style="width:${pct}%"></div></div>
            <div class="cc-meta">
              <span>Fecha ${formatDateBR(status.win.closingDate)} • Vence ${formatDateBR(status.win.dueDate)}</span>
              <span>Disp: ${formatBRL(Math.max(0, card.limit - committed))}</span>
            </div>
          ` : `
            <div class="cc-meta">
              <span>Fecha ${formatDateBR(status.win.closingDate)}</span>
              <span>Vence ${formatDateBR(status.win.dueDate)}</span>
            </div>
          `}
        </div>
      </div>
    `;
  }).join('');

  let detailHtml = '';
  let filteredItems = cardItems;

  if (selectedCardId === 'all') {
    const totalAll = cardItems.reduce((acc, i) => acc + i.amount, 0);
    const totalOpen = state.cards.reduce((acc, c) => {
      if (isInvoicePaid(c.id, mKey)) return acc;
      const sum = cardItems.filter((i) => i.cardId === c.id).reduce((s, i) => s + i.amount, 0);
      return acc + sum;
    }, 0);

    const rowsHtml = state.cards.map((c) => {
      const thisCardItems = cardItems.filter((i) => i.cardId === c.id);
      const total = thisCardItems.reduce((acc, i) => acc + i.amount, 0);
      const status = getInvoiceStatus(c, viewYear, viewMonth, total);
      const paid = status.isPaid;

      return `
        <div class="mini-invoice-row" data-focus-card="${c.id}">
          <div>
            <div class="status-pills-group">
              <span class="dot" style="background:${c.color}"></span>
              <strong style="font-size:0.9rem;">${escapeHtml(c.name)}</strong>
              <span class="status-pill ${status.cycleClass}">${status.cycleLabel}</span>
              <span class="status-pill ${status.payClass}">${status.payLabel}</span>
            </div>
            <div class="split-sub" style="margin-top:3px;">${status.message}</div>
          </div>
          <div style="display:flex; align-items:center; gap:10px;">
            <strong style="font-size:0.95rem;">${formatBRL(total)}</strong>
            <button type="button" class="btn btn-sm ${paid ? 'btn-outline' : 'btn-primary'}" data-quick-pay="${c.id}">
              ${paid ? 'Reabrir' : 'Pagar'}
            </button>
          </div>
        </div>
      `;
    }).join('');

    detailHtml = `
      <div class="invoice-detail-card">
        <div class="invoice-detail-head" style="margin-bottom:0;">
          <div>
            <div class="section-title">Consolidado de Faturas</div>
            <div class="split-sub">Em aberto neste mês: <strong>${formatBRL(totalOpen)}</strong></div>
          </div>
          <div style="font-size:1.15rem; font-weight:800;">${formatBRL(totalAll)}</div>
        </div>
      </div>
      <div class="all-cards-invoice-list">${rowsHtml}</div>
    `;
  } else {
    const card = getCardById(selectedCardId);
    filteredItems = cardItems.filter((i) => i.cardId === card.id);
    const total = filteredItems.reduce((acc, i) => acc + i.amount, 0);
    const status = getInvoiceStatus(card, viewYear, viewMonth, total);
    const paid = status.isPaid;
    const committed = getCardCommittedAmount(card);

    const subsTotal = filteredItems.filter((i) => i.type === 'subscription').reduce((a, i) => a + i.amount, 0);
    const instTotal = filteredItems.filter((i) => !!i.installmentLabel).reduce((a, i) => a + i.amount, 0);
    const spotTotal = Math.max(0, total - subsTotal - instTotal);

    detailHtml = `
      <div class="invoice-detail-card">
        <div class="invoice-detail-head">
          <div>
            <div class="status-pills-group">
              <span class="dot" style="background:${card.color}"></span>
              <span class="section-title">${escapeHtml(card.name)}</span>
              <span class="status-pill ${status.cycleClass}">${status.cycleLabel}</span>
              <span class="status-pill ${status.payClass}">${status.payLabel}</span>
            </div>
            <div class="split-sub" style="margin-top:5px;">
              <button type="button" class="link-btn" id="showAllCardsBtn">← Ver todos os cartões</button>
            </div>
          </div>
          <div style="display:flex; gap:6px; align-items:center;">
            <button type="button" class="icon-btn" id="editSelectedCardBtn" title="Editar cartão" aria-label="Editar cartão">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
            </button>
            <button type="button" class="btn btn-sm ${paid ? 'btn-outline' : 'btn-primary'}" id="paySelectedInvoiceBtn">
              ${paid ? 'Reabrir Fatura' : 'Pagar Fatura'}
            </button>
          </div>
        </div>

        <div class="invoice-status-banner ${status.bannerClass}">
          <span>${status.message}</span>
        </div>

        <div class="invoice-dates-grid">
          <div class="invoice-date-cell">
            <span>Período de compras</span>
            <strong>${formatDateBR(status.win.startDate)} a ${formatDateBR(status.win.closingDate)}</strong>
          </div>
          <div class="invoice-date-cell">
            <span>Fechamento</span>
            <strong>Dia ${formatDateBR(status.win.closingDate)}</strong>
          </div>
          <div class="invoice-date-cell">
            <span>Vencimento</span>
            <strong>Dia ${formatDateBR(status.win.dueDate)}</strong>
          </div>
        </div>

        <div class="invoice-breakdown">
          <div class="invoice-chips">
            <span class="badge">À vista: ${formatBRL(spotTotal)}</span>
            <span class="badge">Parcelado: ${formatBRL(instTotal)}</span>
            <span class="badge">Assinaturas: ${formatBRL(subsTotal)}</span>
          </div>
          <span>Melhor dia: dia ${status.win.bestBuyDay}</span>
        </div>

        ${card.limit > 0 ? `
          <div class="split-sub" style="margin-top:8px;">
            Limite comprometido total (incl. parcelas futuras): <strong>${formatBRL(committed)}</strong> de ${formatBRL(card.limit)}
          </div>
        ` : ''}
      </div>
    `;
  }

  container.innerHTML = `
    <div class="cards-carousel">
      ${carouselHtml}
      <button type="button" class="add-card-tile" id="carouselAddCardBtn">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
        <span>Novo Cartão</span>
      </button>
    </div>

    ${detailHtml}

    <div class="section-header-row">
      <span class="section-title">Lançamentos na Fatura</span>
      <span class="split-sub">${filteredItems.length} ${filteredItems.length === 1 ? 'item' : 'itens'}</span>
    </div>

    <div id="cardsListArea">
      ${buildItemListHTML(filteredItems, 'Nenhuma compra ou assinatura nesta fatura.')}
    </div>
  `;

  container.querySelectorAll('[data-select-card]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.selectCard;
      selectedCardId = selectedCardId === id ? 'all' : id;
      render();
    });
  });

  container.querySelectorAll('[data-focus-card]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-quick-pay]')) return;
      selectedCardId = el.dataset.focusCard;
      render();
    });
  });

  container.querySelectorAll('[data-quick-pay]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await toggleCardInvoicePaid(btn.dataset.quickPay, mKey);
    });
  });

  document.getElementById('carouselAddCardBtn').addEventListener('click', () => openCardModal());
  document.getElementById('showAllCardsBtn')?.addEventListener('click', () => {
    selectedCardId = 'all';
    render();
  });
  document.getElementById('editSelectedCardBtn')?.addEventListener('click', () => openCardModal(selectedCardId));
  document.getElementById('paySelectedInvoiceBtn')?.addEventListener('click', async () => {
    await toggleCardInvoicePaid(selectedCardId, mKey);
  });

  bindListEvents(document.getElementById('cardsListArea'));
}

async function toggleCardInvoicePaid(cardId, mKey) {
  const key = `${cardId}_${mKey}`;
  const currentlyPaid = isInvoicePaid(cardId, mKey);
  if (currentlyPaid) {
    delete state.cardPaidInvoices[key];
  } else {
    state.cardPaidInvoices[key] = { paid: true, paidAt: todayISO() };
  }
  await setKV('cardPaidInvoices', state.cardPaidInvoices);
  showToast(!currentlyPaid ? 'Fatura marcada como paga!' : 'Fatura reaberta');
  render();
}

async function togglePaid(id, kind) {
  let nowPaid = false;
  if (kind === 'single') {
    const tx = state.transactions.find((t) => t.id === id);
    if (tx) {
      tx.paid = !tx.paid;
      nowPaid = tx.paid;
      await putItem('transactions', tx);
    }
  } else {
    const mKey = getMonthKey(viewYear, viewMonth);
    const key = `${id}_${mKey}`;
    state.recurringPaid[key] = !state.recurringPaid[key];
    nowPaid = state.recurringPaid[key];
    await setKV('recurringPaid', state.recurringPaid);
  }
  showToast(nowPaid ? 'Marcado como concluído' : 'Marcado como pendente');
  render();
}

// Navegação de Mês
document.getElementById('prevMonth').addEventListener('click', () => {
  const next = addMonths(viewYear, viewMonth, -1);
  viewYear = next.year;
  viewMonth = next.month;
  render();
});

document.getElementById('nextMonth').addEventListener('click', () => {
  const next = addMonths(viewYear, viewMonth, 1);
  viewYear = next.year;
  viewMonth = next.month;
  render();
});

document.getElementById('jumpTodayBtn').addEventListener('click', () => {
  const now = getNow();
  viewYear = now.getFullYear();
  viewMonth = now.getMonth();
  render();
});

// Modal Movimentação
const entryModal = document.getElementById('entryModal');
const entryForm = document.getElementById('entryForm');
const entryMethodSelect = document.getElementById('entryMethod');
const entryCardSelect = document.getElementById('entryCardId');
const entryDateInput = document.getElementById('entryDate');
const entryAmountInput = document.getElementById('entryAmount');

function populateCardSelect(selectedId = null) {
  entryCardSelect.innerHTML = state.cards.map((c) =>
    `<option value="${c.id}">${escapeHtml(c.name)}</option>`
  ).join('');
  if (selectedId && state.cards.some((c) => c.id === selectedId)) {
    entryCardSelect.value = selectedId;
  } else if (selectedCardId !== 'all') {
    entryCardSelect.value = selectedCardId;
  }
}

function updateInvoicePreview() {
  const hint = document.getElementById('invoicePreviewHint');
  const isIncome = currentFormType === 'income';
  const isCard = !isIncome && entryMethodSelect.value === 'credit_card';
  const dateStr = entryDateInput.value;

  if (!isCard || !dateStr) {
    hint.style.display = 'none';
    return;
  }

  const card = getCardById(entryCardSelect.value);
  const invMonthKey = getInvoiceMonthForPurchase(dateStr, card);
  const [iy, im] = invMonthKey.split('-').map(Number);
  const win = getInvoiceWindow(iy, im - 1, card);

  const isEdit = !!document.getElementById('entryId').value;
  const installments = !isEdit && currentFormType === 'purchase'
    ? (parseInt(instSelect.value, 10) || 1)
    : 1;
  const amount = parseFloat(entryAmountInput.value) || 0;

  let text = `Entra na fatura de <strong>${formatMonthLabel(invMonthKey)}</strong> (fecha ${formatDateBR(win.closingDate)} • vence ${formatDateBR(win.dueDate)})`;
  if (installments > 1) {
    const perInst = amount > 0 ? ` de ${formatBRL(amount / installments)}` : '';
    text = `${installments}x${perInst} — 1ª parcela na fatura de <strong>${formatMonthLabel(invMonthKey)}</strong> (vence ${formatDateBR(win.dueDate)})`;
  }

  hint.innerHTML = text;
  hint.style.display = 'block';
}

function updatePaymentUI() {
  const isIncome = currentFormType === 'income';
  const isCard = !isIncome && entryMethodSelect.value === 'credit_card';
  document.getElementById('paymentFieldsRow').style.display = isIncome ? 'none' : 'grid';
  document.getElementById('entryCardGroup').style.display = isCard ? 'block' : 'none';
  updateInvoicePreview();
}

[entryMethodSelect, entryCardSelect, entryDateInput, instSelect, entryAmountInput].forEach((el) => {
  el.addEventListener('change', updatePaymentUI);
  el.addEventListener('input', updateInvoicePreview);
});

function setFormType(type) {
  currentFormType = type;
  document.querySelectorAll('#typeGrid .type-option').forEach((b) => {
    b.classList.toggle('active', b.dataset.type === type);
  });

  const isEdit = !!document.getElementById('entryId').value;
  const titleInput = document.getElementById('entryTitle');

  if (type === 'income') {
    document.getElementById('entryDateLabel').textContent = 'Data do Recebimento';
    titleInput.placeholder = 'Ex: Salário, Freelance, Bônus...';
    document.getElementById('recurringLabel').textContent = 'Receita fixa (repetir todo mês)';
  } else if (type === 'bill') {
    document.getElementById('entryDateLabel').textContent = 'Vencimento';
    titleInput.placeholder = 'Ex: Aluguel, Internet, Energia...';
    document.getElementById('recurringLabel').textContent = 'Conta fixa (repetir todo mês)';
  } else if (type === 'subscription') {
    document.getElementById('entryDateLabel').textContent = 'Dia da Cobrança';
    titleInput.placeholder = 'Ex: Netflix, Spotify, iCloud...';
  } else {
    document.getElementById('entryDateLabel').textContent = 'Data da Compra';
    titleInput.placeholder = 'Ex: Supermercado, Farmácia...';
  }

  document.getElementById('installmentsGroup').style.display =
    type === 'purchase' && !isEdit ? 'block' : 'none';

  document.getElementById('recurringGroup').style.display =
    (type === 'bill' || type === 'income') && !isEdit ? 'block' : 'none';

  if (!isEdit) {
    if (type === 'subscription') entryMethodSelect.value = 'credit_card';
    else if (type === 'purchase' && activeScreen === 'cards') entryMethodSelect.value = 'credit_card';
  }
  updatePaymentUI();
}

document.getElementById('typeGrid').addEventListener('click', (e) => {
  const btn = e.target.closest('.type-option');
  if (btn) setFormType(btn.dataset.type);
});

function openNewModal() {
  entryForm.reset();
  editingRecurringDay = null;
  populateCardSelect();
  document.getElementById('entryId').value = '';
  document.getElementById('entryKind').value = '';
  document.getElementById('entryGroupId').value = '';
  document.getElementById('entryModalTitle').textContent = 'Nova Movimentação';
  document.getElementById('typeSelectorGroup').style.display = 'block';
  document.getElementById('deleteEntryBtn').style.display = 'none';
  document.getElementById('deleteGroupBtn').style.display = 'none';
  document.getElementById('endRecurringBtn').style.display = 'none';

  let defaultType = 'bill';
  if (activeScreen === 'transactions' && txFilter !== 'all') defaultType = txFilter;
  else if (activeScreen === 'cards') defaultType = 'purchase';

  const now = getNow();
  entryDateInput.value = getMonthKey(viewYear, viewMonth) === getMonthKey(now.getFullYear(), now.getMonth())
    ? todayISO()
    : clampedDate(viewYear, viewMonth, now.getDate());

  entryMethodSelect.value = activeScreen === 'cards' ? 'credit_card' : 'pix_debit';
  setFormType(defaultType);
  entryModal.classList.add('open');
  setTimeout(() => document.getElementById('entryTitle').focus(), 100);
}

function openEditModal(id, kind) {
  entryForm.reset();
  editingRecurringDay = null;
  document.getElementById('entryId').value = id;
  document.getElementById('entryKind').value = kind;
  document.getElementById('typeSelectorGroup').style.display = 'none';
  document.getElementById('installmentsGroup').style.display = 'none';
  document.getElementById('recurringGroup').style.display = 'none';
  document.getElementById('deleteEntryBtn').style.display = 'inline-flex';

  if (kind === 'single') {
    const item = state.transactions.find((t) => t.id === id);
    if (!item) return;
    populateCardSelect(item.cardId);
    document.getElementById('entryModalTitle').textContent = 'Editar Movimentação';
    document.getElementById('entryGroupId').value = item.groupId || '';
    document.getElementById('entryTitle').value = item.title;
    entryAmountInput.value = item.amount;
    entryDateInput.value = item.purchaseDate || item.date;
    entryMethodSelect.value = item.paymentMethod === 'credit_card' ? 'credit_card' : 'pix_debit';
    document.getElementById('endRecurringBtn').style.display = 'none';
    document.getElementById('deleteGroupBtn').style.display = item.groupId ? 'inline-flex' : 'none';
    setFormType(item.type);
  } else {
    const rec = state.recurring.find((r) => r.id === id);
    if (!rec) return;
    editingRecurringDay = rec.day;
    populateCardSelect(rec.cardId);
    document.getElementById('entryModalTitle').textContent = 'Editar Recorrência';
    document.getElementById('entryGroupId').value = '';
    document.getElementById('entryTitle').value = rec.title;
    entryAmountInput.value = rec.amount;
    entryDateInput.value = clampedDate(viewYear, viewMonth, rec.day);
    entryMethodSelect.value = rec.paymentMethod === 'credit_card' ? 'credit_card' : 'pix_debit';
    document.getElementById('endRecurringBtn').style.display = 'inline-flex';
    document.getElementById('deleteGroupBtn').style.display = 'none';
    setFormType(rec.type);
  }

  entryModal.classList.add('open');
}

document.getElementById('addBtn').addEventListener('click', openNewModal);
document.getElementById('closeEntryModal').addEventListener('click', () => entryModal.classList.remove('open'));
entryModal.addEventListener('click', (e) => {
  if (e.target === entryModal) entryModal.classList.remove('open');
});

entryForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('entryId').value;
  const kind = document.getElementById('entryKind').value;
  const title = document.getElementById('entryTitle').value.trim();
  const amount = parseFloat(entryAmountInput.value);
  const dateStr = entryDateInput.value;

  const isIncome = currentFormType === 'income';
  const paymentMethod = isIncome ? 'account' : entryMethodSelect.value;
  const cardId = paymentMethod === 'credit_card' ? entryCardSelect.value : null;

  if (!title || isNaN(amount) || amount <= 0 || !dateStr) return;
  const [y, m, d] = dateStr.split('-').map(Number);

  if (id) {
    if (kind === 'single') {
      const item = state.transactions.find((t) => t.id === id);
      if (item) {
        const wasCard = item.paymentMethod === 'credit_card';
        const nowCard = paymentMethod === 'credit_card';
        Object.assign(item, {
          title,
          amount,
          date: dateStr,
          purchaseDate: dateStr,
          paymentMethod,
          cardId,
          paid: wasCard !== nowCard ? false : item.paid
        });
        await putItem('transactions', item);
      }
    } else {
      const rec = state.recurring.find((r) => r.id === id);
      if (rec) {
        const clampedOrig = clampedDate(y, m - 1, editingRecurringDay ?? rec.day);
        const dayToSave = editingRecurringDay && dateStr === clampedOrig ? editingRecurringDay : d;
        Object.assign(rec, { title, amount, day: dayToSave, paymentMethod, cardId });
        await putItem('recurring', rec);
      }
    }
    editingRecurringDay = null;
    showToast('Movimentação atualizada');
  } else {
    const isFixed = (currentFormType === 'bill' || isIncome) && document.getElementById('entryFixed').checked;

    if (currentFormType === 'subscription' || isFixed) {
      const rec = {
        id: uid(),
        title,
        amount,
        type: currentFormType,
        paymentMethod,
        cardId,
        day: d,
        startMonth: getMonthKey(y, m - 1),
        endMonth: null
      };
      state.recurring.push(rec);
      await putItem('recurring', rec);
      if (paymentMethod === 'credit_card') {
        const invMonth = getInvoiceMonthForPurchase(dateStr, getCardById(cardId));
        showToast(`Lançada na fatura de ${formatMonthShort(invMonth)}`);
      } else {
        showToast('Recorrência salva');
      }
    } else if (currentFormType === 'purchase') {
      const installments = parseInt(instSelect.value, 10) || 1;
      const groupId = installments > 1 ? uid() : null;
      const perInstallment = Math.round((amount / installments) * 100) / 100;
      const newItems = [];

      for (let i = 0; i < installments; i++) {
        const target = addMonths(y, m - 1, i);
        const itemAmount = i === installments - 1
          ? Math.round((amount - perInstallment * (installments - 1)) * 100) / 100
          : perInstallment;

        newItems.push({
          id: uid(),
          title,
          amount: itemAmount,
          type: 'purchase',
          paymentMethod,
          cardId,
          purchaseDate: dateStr,
          installmentIndex: i,
          date: clampedDate(target.year, target.month, d),
          paid: paymentMethod === 'pix_debit' && installments === 1,
          groupId,
          installmentLabel: installments > 1 ? `${i + 1}/${installments}` : null
        });
      }
      state.transactions.push(...newItems);
      await putMany('transactions', newItems);

      if (paymentMethod === 'credit_card') {
        const firstInv = getInvoiceMonthForPurchase(dateStr, getCardById(cardId));
        showToast(`Compra na fatura de ${formatMonthShort(firstInv)}`);
      } else {
        showToast('Compra adicionada');
      }
    } else {
      const tx = {
        id: uid(),
        title,
        amount,
        type: currentFormType,
        paymentMethod,
        cardId,
        purchaseDate: dateStr,
        date: dateStr,
        paid: false
      };
      state.transactions.push(tx);
      await putItem('transactions', tx);
      if (paymentMethod === 'credit_card') {
        const invMonth = getInvoiceMonthForPurchase(dateStr, getCardById(cardId));
        showToast(`Lançada na fatura de ${formatMonthShort(invMonth)}`);
      } else {
        showToast('Movimentação adicionada');
      }
    }
  }

  entryModal.classList.remove('open');
  render();
});

document.getElementById('deleteEntryBtn').addEventListener('click', async () => {
  const id = document.getElementById('entryId').value;
  const kind = document.getElementById('entryKind').value;
  if (kind === 'single') {
    state.transactions = state.transactions.filter((t) => t.id !== id);
    await deleteItem('transactions', id);
  } else {
    state.recurring = state.recurring.filter((r) => r.id !== id);
    await deleteItem('recurring', id);
  }
  entryModal.classList.remove('open');
  showToast('Excluído');
  render();
});

document.getElementById('deleteGroupBtn').addEventListener('click', async () => {
  const groupId = document.getElementById('entryGroupId').value;
  if (!groupId) return;
  const toDelete = state.transactions.filter((t) => t.groupId === groupId);
  state.transactions = state.transactions.filter((t) => t.groupId !== groupId);
  for (const item of toDelete) {
    await deleteItem('transactions', item.id);
  }
  entryModal.classList.remove('open');
  showToast('Parcelas excluídas');
  render();
});

document.getElementById('endRecurringBtn').addEventListener('click', async () => {
  const id = document.getElementById('entryId').value;
  const rec = state.recurring.find((r) => r.id === id);
  if (rec) {
    const targetMonth = getMonthKey(viewYear, viewMonth);
    rec.endMonth = targetMonth < rec.startMonth ? rec.startMonth : targetMonth;
    await putItem('recurring', rec);
  }
  entryModal.classList.remove('open');
  showToast('Recorrência encerrada neste mês');
  render();
});

// Modal de Cartões
const cardModal = document.getElementById('cardModal');
const cardForm = document.getElementById('cardForm');
const cardClosingInput = document.getElementById('cardClosingDayInput');
const cardDueInput = document.getElementById('cardDueDayInput');

function updateCardCycleHint() {
  const closingDay = Math.min(31, Math.max(1, parseInt(cardClosingInput.value, 10) || 28));
  const dueDay = Math.min(31, Math.max(1, parseInt(cardDueInput.value, 10) || 5));
  const bestDay = closingDay >= 31 ? 1 : closingDay + 1;
  const timing = dueDay > closingDay ? 'do mesmo mês' : 'do mês seguinte';

  document.getElementById('cardCycleHint').innerHTML =
    `Fecha dia <strong>${closingDay}</strong> e vence dia <strong>${dueDay}</strong> ${timing}. Compras feitas após o dia ${closingDay} entram na próxima fatura (melhor dia de compra: <strong>dia ${bestDay}</strong>).`;
}

cardClosingInput.addEventListener('input', updateCardCycleHint);
cardDueInput.addEventListener('input', updateCardCycleHint);

function selectColor(color) {
  selectedCardColor = color;
  document.querySelectorAll('#cardColorPicker .color-option').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.color === color);
  });
}

document.getElementById('cardColorPicker').addEventListener('click', (e) => {
  const btn = e.target.closest('.color-option');
  if (btn) selectColor(btn.dataset.color);
});

function openCardModal(cardId = null) {
  cardForm.reset();
  document.getElementById('cardIdInput').value = cardId || '';

  if (cardId) {
    const card = getCardById(cardId);
    document.getElementById('cardModalTitle').textContent = 'Editar Cartão';
    document.getElementById('cardNameInput').value = card.name;
    document.getElementById('cardLimitInput').value = card.limit;
    cardClosingInput.value = card.closingDay;
    cardDueInput.value = card.dueDay;
    selectColor(card.color);
    document.getElementById('deleteCardBtn').style.display = state.cards.length > 1 ? 'inline-flex' : 'none';
  } else {
    document.getElementById('cardModalTitle').textContent = 'Novo Cartão';
    cardClosingInput.value = 28;
    cardDueInput.value = 5;
    selectColor('#8b5cf6');
    document.getElementById('deleteCardBtn').style.display = 'none';
  }

  updateCardCycleHint();
  cardModal.classList.add('open');
}

document.getElementById('closeCardModal').addEventListener('click', () => cardModal.classList.remove('open'));
cardModal.addEventListener('click', (e) => {
  if (e.target === cardModal) cardModal.classList.remove('open');
});

cardForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('cardIdInput').value;
  const name = document.getElementById('cardNameInput').value.trim();
  const limit = parseFloat(document.getElementById('cardLimitInput').value) || 0;
  const closingDay = Math.min(31, Math.max(1, parseInt(cardClosingInput.value, 10) || 28));
  const dueDay = Math.min(31, Math.max(1, parseInt(cardDueInput.value, 10) || 5));

  if (!name) return;

  if (id) {
    const card = state.cards.find((c) => c.id === id);
    if (card) {
      Object.assign(card, { name, limit, closingDay, dueDay, color: selectedCardColor });
      await putItem('cards', card);
    }
  } else {
    const newCard = { id: uid(), name, limit, closingDay, dueDay, color: selectedCardColor };
    state.cards.push(newCard);
    await putItem('cards', newCard);
    if (activeScreen === 'cards') selectedCardId = newCard.id;
  }

  cardModal.classList.remove('open');
  renderCardsInSettings();
  showToast('Cartão salvo');
  render();
});

document.getElementById('deleteCardBtn').addEventListener('click', async () => {
  if (state.cards.length <= 1) return;
  const id = document.getElementById('cardIdInput').value;
  state.cards = state.cards.filter((c) => c.id !== id);
  await deleteItem('cards', id);
  if (selectedCardId === id) selectedCardId = 'all';
  cardModal.classList.remove('open');
  renderCardsInSettings();
  showToast('Cartão excluído');
  render();
});

// Modal Configurações & Backup
const settingsModal = document.getElementById('settingsModal');

function renderCardsInSettings() {
  const list = document.getElementById('cardsSettingsList');
  list.innerHTML = state.cards.map((c) => `
    <div class="card-settings-row">
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="dot" style="background:${c.color}"></span>
        <div>
          <div style="font-size:0.88rem; font-weight:600;">${escapeHtml(c.name)}</div>
          <div style="font-size:0.74rem; color:var(--muted);">Limite ${formatBRL(c.limit)} • Fecha ${c.closingDay} • Vence ${c.dueDay}</div>
        </div>
      </div>
      <button type="button" class="btn btn-outline btn-sm" data-settings-edit-card="${c.id}">Editar</button>
    </div>
  `).join('');

  list.querySelectorAll('[data-settings-edit-card]').forEach((btn) => {
    btn.addEventListener('click', () => openCardModal(btn.dataset.settingsEditCard));
  });
}

document.getElementById('settingsBtn').addEventListener('click', () => {
  renderCardsInSettings();
  settingsModal.classList.add('open');
});

document.getElementById('addCardFromSettingsBtn').addEventListener('click', () => openCardModal());
document.getElementById('closeSettingsModal').addEventListener('click', () => settingsModal.classList.remove('open'));
settingsModal.addEventListener('click', (e) => {
  if (e.target === settingsModal) settingsModal.classList.remove('open');
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    entryModal.classList.remove('open');
    cardModal.classList.remove('open');
    settingsModal.classList.remove('open');
  }
});

document.getElementById('checkUpdateBtn').addEventListener('click', async () => {
  if (!swRegistration) {
    showToast(`Versão ${APP_VERSION} ativa`);
    return;
  }
  showToast('Verificando atualização...');
  try {
    await swRegistration.update();
    if (swRegistration.waiting) {
      swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
    } else if (!swRegistration.installing) {
      showToast(`App já está atualizado (${APP_VERSION})`);
    }
  } catch {
    showToast('Sem conexão para verificar');
  }
});

document.getElementById('exportBtn').addEventListener('click', async () => {
  const dump = await exportDatabase();
  const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `financa-backup-${todayISO()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Backup exportado');
});

document.getElementById('importInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      await importDatabase(JSON.parse(reader.result));
      await loadAllFromDB();
      settingsModal.classList.remove('open');
      showToast('Backup restaurado');
      render();
    } catch {
      alert('Arquivo de backup inválido.');
    }
  };
  reader.readAsText(file);
  e.target.value = '';
});

document.getElementById('loadSampleBtn').addEventListener('click', async () => {
  const currMonth = getMonthKey(viewYear, viewMonth);
  const prev = addMonths(viewYear, viewMonth, -1);
  const prevMonth = getMonthKey(prev.year, prev.month);

  const sampleCards = [
    { id: 'c_nubank', name: 'Nubank', limit: 3500, closingDay: 28, dueDay: 5, color: '#8b5cf6' },
    { id: 'c_inter', name: 'Inter', limit: 2000, closingDay: 3, dueDay: 10, color: '#f97316' }
  ];

  const salaryId = uid();
  const sampleRecurring = [
    { id: salaryId, title: 'Salário', amount: 4800, type: 'income', paymentMethod: 'account', cardId: null, day: 5, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Aluguel', amount: 1650, type: 'bill', paymentMethod: 'pix_debit', cardId: null, day: 10, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Internet Fibra', amount: 119.90, type: 'bill', paymentMethod: 'pix_debit', cardId: null, day: 15, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Spotify Duo', amount: 27.90, type: 'subscription', paymentMethod: 'credit_card', cardId: 'c_nubank', day: 8, startMonth: prevMonth, endMonth: null },
    { id: uid(), title: 'Netflix', amount: 44.90, type: 'subscription', paymentMethod: 'credit_card', cardId: 'c_inter', day: 2, startMonth: currMonth, endMonth: null }
  ];

  const compraNubankAntes = clampedDate(prev.year, prev.month, 20);
  const compraNubankDepois = clampedDate(viewYear, viewMonth, 2);
  const compraInterAntes = clampedDate(viewYear, viewMonth, 2);
  const compraInterDepois = clampedDate(viewYear, viewMonth, 6);

  const sampleTx = [
    { id: uid(), title: 'Freela Design', amount: 650.00, type: 'income', paymentMethod: 'account', cardId: null, purchaseDate: clampedDate(viewYear, viewMonth, 20), date: clampedDate(viewYear, viewMonth, 20), paid: false },
    { id: uid(), title: 'Energia Elétrica', amount: 185.40, type: 'bill', paymentMethod: 'pix_debit', cardId: null, purchaseDate: clampedDate(viewYear, viewMonth, 12), date: clampedDate(viewYear, viewMonth, 12), paid: true },
    { id: uid(), title: 'Supermercado', amount: 420.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_inter', purchaseDate: compraInterAntes, installmentIndex: 0, date: compraInterAntes, paid: false },
    { id: uid(), title: 'Restaurante (pós-fech.)', amount: 135.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_inter', purchaseDate: compraInterDepois, installmentIndex: 0, date: compraInterDepois, paid: false },
    { id: uid(), title: 'Tênis Corrida', amount: 250.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', purchaseDate: compraNubankAntes, installmentIndex: 0, date: compraNubankAntes, paid: false, groupId: 'demo', installmentLabel: '1/2' },
    { id: uid(), title: 'Tênis Corrida', amount: 250.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', purchaseDate: compraNubankAntes, installmentIndex: 1, date: compraNubankAntes, paid: false, groupId: 'demo', installmentLabel: '2/2' },
    { id: uid(), title: 'Farmácia', amount: 89.50, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', purchaseDate: compraNubankDepois, installmentIndex: 0, date: compraNubankDepois, paid: false }
  ];

  await clearAllData();
  await putMany('cards', sampleCards);
  await putMany('recurring', sampleRecurring);
  await putMany('transactions', sampleTx);
  await setKV('recurringPaid', { [`${salaryId}_${currMonth}`]: true });
  await loadAllFromDB();

  settingsModal.classList.remove('open');
  showToast('Dados de exemplo carregados');
  render();
});

document.getElementById('clearAllBtn').addEventListener('click', async () => {
  if (confirm('Deseja apagar todo o banco de dados local?')) {
    await clearAllData();
    await loadAllFromDB();
    settingsModal.classList.remove('open');
    showToast('Banco de dados limpo');
    render();
  }
});

// Inicialização
(async function init() {
  initTheme();
  setupServiceWorker();
  await loadAllFromDB();
  render();
})();
