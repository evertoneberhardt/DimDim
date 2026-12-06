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

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

const THEME_KEY = 'financa_minimal_theme';

const state = {
  cards: [],
  transactions: [],
  recurring: [],
  recurringPaid: {},
  cardPaidInvoices: {}
};

const today = new Date();
let viewYear = today.getFullYear();
let viewMonth = today.getMonth();
let activeScreen = 'overview'; // 'overview' | 'transactions' | 'cards'
let txFilter = 'all';          // 'all' | 'income' | 'bill' | 'purchase' | 'subscription'
let txSearch = '';
let selectedCardId = 'all';    // 'all' ou card.id
let currentFormType = 'bill';
let selectedCardColor = '#171717';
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

function addMonths(year, month, offset) {
  const total = year * 12 + month + offset;
  return {
    year: Math.floor(total / 12),
    month: ((total % 12) + 12) % 12
  };
}

function formatDateBR(dateStr) {
  const [, m, d] = dateStr.split('-');
  return `${d}/${m}`;
}

function todayISO() {
  const y = today.getFullYear();
  const m = String(today.getMonth() + 1).padStart(2, '0');
  const d = String(today.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function clampedDate(year, month, day) {
  const maxDay = new Date(year, month + 1, 0).getDate();
  const safeDay = Math.min(day, maxDay);
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(safeDay).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function getCardById(cardId) {
  return state.cards.find((c) => c.id === cardId) || state.cards[0] || {
    id: 'removed',
    name: 'Cartão',
    limit: 0,
    dueDay: 10,
    color: '#71717a'
  };
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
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

  state.cards = cards;
  state.transactions = transactions;
  state.recurring = recurring;
  state.recurringPaid = recurringPaid;
  state.cardPaidInvoices = cardPaidInvoices;

  if (state.cards.length === 0) {
    const defaultCard = {
      id: 'card_default',
      name: 'Cartão Principal',
      limit: 3000,
      dueDay: 10,
      color: '#171717'
    };
    await putItem('cards', defaultCard);
    state.cards.push(defaultCard);
  }

  if (selectedCardId !== 'all' && !state.cards.some((c) => c.id === selectedCardId)) {
    selectedCardId = 'all';
  }
}

// Itens do Mês
function getMonthItems(year, month) {
  const mKey = getMonthKey(year, month);

  const singles = state.transactions
    .filter((t) => t.date.startsWith(mKey))
    .map((t) => {
      const isCard = t.type !== 'income' && t.paymentMethod === 'credit_card';
      const paid = isCard
        ? !!state.cardPaidInvoices[`${t.cardId}_${mKey}`]
        : !!t.paid;
      return { ...t, kind: 'single', isPaid: paid };
    });

  const recurrings = state.recurring
    .filter((r) => mKey >= r.startMonth && (!r.endMonth || mKey <= r.endMonth))
    .map((r) => {
      const isCard = r.type !== 'income' && r.paymentMethod === 'credit_card';
      const paid = isCard
        ? !!state.cardPaidInvoices[`${r.cardId}_${mKey}`]
        : !!state.recurringPaid[`${r.id}_${mKey}`];
      return {
        id: r.id,
        title: r.title,
        amount: r.amount,
        type: r.type,
        paymentMethod: r.paymentMethod,
        cardId: r.cardId,
        date: clampedDate(year, month, r.day),
        kind: 'recurring',
        isPaid: paid
      };
    });

  return [...singles, ...recurrings].sort((a, b) => a.date.localeCompare(b.date));
}

// Renderizador de Lista Reutilizável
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
    const isLate = !isIncome && !item.isPaid && !isCard && item.date < todayStr;
    const subBadges = [];

    subBadges.push(`<span>${formatDateBR(item.date)}</span>`);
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

// Navegação entre as 3 Telas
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
  const mDate = new Date(viewYear, viewMonth, 1);
  document.getElementById('monthLabel').textContent =
    mDate.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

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

  const totalExpense = expenseItems.reduce((acc, i) => acc + i.amount, 0);
  const pendingExpense = expenseItems.filter((i) => !i.isPaid).reduce((acc, i) => acc + i.amount, 0);

  const balance = totalIncome - totalExpense;
  const totalFlow = totalIncome + totalExpense;
  const incPct = totalFlow > 0 ? Math.round((totalIncome / totalFlow) * 100) : 50;
  const expPct = totalFlow > 0 ? 100 - incPct : 50;

  const cardItems = expenseItems.filter((i) => i.paymentMethod === 'credit_card');
  const cardTotal = cardItems.reduce((acc, i) => acc + i.amount, 0);

  const pendingItems = items.filter((i) => !i.isPaid && i.paymentMethod !== 'credit_card');

  const cardTilesHtml = state.cards.map((card) => {
    const used = cardItems
      .filter((i) => (i.cardId || state.cards[0]?.id) === card.id)
      .reduce((acc, i) => acc + i.amount, 0);
    const limit = Number(card.limit) || 0;
    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
    const isPaid = !!state.cardPaidInvoices[`${card.id}_${mKey}`];

    return `
      <div class="overview-card-tile" data-jump-card="${card.id}">
        <div class="split-label">
          <span class="dot" style="background:${card.color}"></span>
          <span>${escapeHtml(card.name)}</span>
        </div>
        <div class="split-value" style="margin-top:6px;">${formatBRL(used)}</div>
        <div class="split-sub">${isPaid ? 'Fatura paga' : `Vence dia ${card.dueDay || 10}`}</div>
        ${limit > 0 ? `
          <div class="progress-track">
            <div class="progress-fill" style="width:${pct}%; background:${card.color}"></div>
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="hero-card">
      <div class="hero-label">Saldo Previsto do Mês</div>
      <div class="hero-balance ${balance > 0 ? 'val-green' : (balance < 0 ? 'val-red' : '')}">${formatBRL(balance)}</div>

      <div class="ratio-bar">
        <div class="ratio-income" style="width:${incPct}%"></div>
        <div class="ratio-expense" style="width:${expPct}%"></div>
      </div>

      <div class="hero-split">
        <div>
          <div class="split-label"><span class="dot" style="background:var(--green)"></span> Receitas</div>
          <div class="split-value val-green">${formatBRL(totalIncome)}</div>
          <div class="split-sub">Recebido: ${formatBRL(receivedIncome)}</div>
        </div>
        <div>
          <div class="split-label"><span class="dot" style="background:var(--text)"></span> Despesas</div>
          <div class="split-value">${formatBRL(totalExpense)}</div>
          <div class="split-sub">A pagar: ${formatBRL(pendingExpense)}</div>
        </div>
      </div>
    </div>

    <div class="mini-kpi-grid">
      <div class="mini-kpi">
        <span class="split-label">Pendências Diretas</span>
        <div class="split-value val-amber">${pendingItems.length} ${pendingItems.length === 1 ? 'item' : 'itens'}</div>
        <div class="split-sub">Contas e recebimentos</div>
      </div>
      <div class="mini-kpi">
        <span class="split-label">Total em Cartões</span>
        <div class="split-value">${formatBRL(cardTotal)}</div>
        <div class="split-sub">${state.cards.length} ${state.cards.length === 1 ? 'cartão ativo' : 'cartões ativos'}</div>
      </div>
    </div>

    <div class="section-block">
      <div class="section-header-row">
        <span class="section-title">Cartões de Crédito</span>
        <button class="link-btn" id="goToCardsBtn">Ver todos →</button>
      </div>
      <div class="overview-cards-row">${cardTilesHtml}</div>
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

// TELA 2: MOVIMENTAÇÕES (Receitas, Contas, Compras e Assinaturas)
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
  }

  updateTransactionsList(items);
}

function updateTransactionsList(items) {
  const container = document.getElementById('screen-transactions');
  container.querySelectorAll('#txFilterPills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === txFilter);
  });

  const q = txSearch.trim().toLowerCase();
  const filtered = items.filter((item) => {
    const matchType = txFilter === 'all' || item.type === txFilter;
    const matchText = !q || item.title.toLowerCase().includes(q);
    return matchType && matchText;
  });

  const netSum = filtered.reduce((acc, i) => acc + (i.type === 'income' ? i.amount : -i.amount), 0);
  const absSum = filtered.reduce((acc, i) => acc + i.amount, 0);

  document.getElementById('txCountLabel').textContent =
    `${filtered.length} ${filtered.length === 1 ? 'movimentação' : 'movimentações'}`;

  document.getElementById('txTotalLabel').textContent =
    txFilter === 'all' ? `Líquido: ${formatBRL(netSum)}` : `Total: ${formatBRL(absSum)}`;

  const listArea = document.getElementById('txListArea');
  listArea.innerHTML = buildItemListHTML(filtered, 'Nenhuma movimentação encontrada.');
  bindListEvents(listArea);
}

// TELA 3: CARTÕES
function renderCardsScreen(items, mKey) {
  const container = document.getElementById('screen-cards');
  const cardItems = items.filter((i) => i.type !== 'income' && i.paymentMethod === 'credit_card');

  const carouselHtml = state.cards.map((card) => {
    const used = cardItems
      .filter((i) => (i.cardId || state.cards[0]?.id) === card.id)
      .reduce((acc, i) => acc + i.amount, 0);
    const limit = Number(card.limit) || 0;
    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
    const isPaid = !!state.cardPaidInvoices[`${card.id}_${mKey}`];
    const isSelected = selectedCardId === card.id;
    const isDimmed = selectedCardId !== 'all' && !isSelected;

    return `
      <div class="credit-card-visual ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}"
           style="background:${card.color};" data-select-card="${card.id}">
        <div class="cc-top">
          <span class="cc-name">${escapeHtml(card.name)}</span>
          <span class="cc-status-pill">${isPaid ? 'Paga' : `Dia ${card.dueDay || 10}`}</span>
        </div>
        <div>
          <div class="cc-amount-label">Fatura do mês</div>
          <div class="cc-amount">${formatBRL(used)}</div>
        </div>
        <div class="cc-footer">
          ${limit > 0 ? `
            <div class="cc-bar-track"><div class="cc-bar-fill" style="width:${pct}%"></div></div>
            <div class="cc-meta">
              <span>${pct}% usado</span>
              <span>Disp: ${formatBRL(Math.max(0, limit - used))}</span>
            </div>
          ` : `<div class="cc-meta"><span>Sem limite definido</span></div>`}
        </div>
      </div>
    `;
  }).join('');

  let actionBarHtml = '';
  let filteredItems = cardItems;

  if (selectedCardId === 'all') {
    const totalAll = cardItems.reduce((acc, i) => acc + i.amount, 0);
    actionBarHtml = `
      <div class="card-action-bar">
        <div>
          <div class="section-title">Todos os Cartões</div>
          <div class="split-sub">Toque em um cartão acima para filtrar ou pagar</div>
        </div>
        <div class="split-value">${formatBRL(totalAll)}</div>
      </div>
    `;
  } else {
    const card = getCardById(selectedCardId);
    const invoiceKey = `${card.id}_${mKey}`;
    const isPaid = !!state.cardPaidInvoices[invoiceKey];
    filteredItems = cardItems.filter((i) => (i.cardId || state.cards[0]?.id) === card.id);

    actionBarHtml = `
      <div class="card-action-bar">
        <div>
          <div class="section-title">${escapeHtml(card.name)}</div>
          <div class="split-sub">
            <button class="link-btn" id="showAllCardsBtn">← Ver todos os cartões</button>
          </div>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          <button class="icon-btn" id="editSelectedCardBtn" title="Editar cartão" aria-label="Editar cartão">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
          </button>
          <button class="btn btn-sm ${isPaid ? 'btn-outline' : 'btn-primary'}" id="paySelectedInvoiceBtn">
            ${isPaid ? 'Reabrir Fatura' : 'Pagar Fatura'}
          </button>
        </div>
      </div>
    `;
  }

  container.innerHTML = `
    <div class="cards-carousel">
      ${carouselHtml}
      <button class="add-card-tile" id="carouselAddCardBtn">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
        <span>Novo Cartão</span>
      </button>
    </div>

    ${actionBarHtml}

    <div class="section-header-row">
      <span class="section-title">Lançamentos no Cartão</span>
      <span class="split-sub">${filteredItems.length} ${filteredItems.length === 1 ? 'item' : 'itens'}</span>
    </div>

    <div id="cardsListArea">
      ${buildItemListHTML(filteredItems, 'Nenhuma compra ou assinatura neste cartão.')}
    </div>
  `;

  container.querySelectorAll('[data-select-card]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.selectCard;
      selectedCardId = selectedCardId === id ? 'all' : id;
      render();
    });
  });

  document.getElementById('carouselAddCardBtn').addEventListener('click', () => openCardModal());
  document.getElementById('showAllCardsBtn')?.addEventListener('click', () => {
    selectedCardId = 'all';
    render();
  });
  document.getElementById('editSelectedCardBtn')?.addEventListener('click', () => openCardModal(selectedCardId));
  document.getElementById('paySelectedInvoiceBtn')?.addEventListener('click', async () => {
    const key = `${selectedCardId}_${mKey}`;
    state.cardPaidInvoices[key] = !state.cardPaidInvoices[key];
    await setKV('cardPaidInvoices', state.cardPaidInvoices);
    showToast(state.cardPaidInvoices[key] ? 'Fatura marcada como paga!' : 'Fatura reaberta');
    render();
  });

  bindListEvents(document.getElementById('cardsListArea'));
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

// Modal Movimentação
const entryModal = document.getElementById('entryModal');
const entryForm = document.getElementById('entryForm');
const entryMethodSelect = document.getElementById('entryMethod');

function populateCardSelect(selectedId = null) {
  const select = document.getElementById('entryCardId');
  select.innerHTML = state.cards.map((c) =>
    `<option value="${c.id}">${escapeHtml(c.name)}</option>`
  ).join('');
  if (selectedId && state.cards.some((c) => c.id === selectedId)) {
    select.value = selectedId;
  } else if (selectedCardId !== 'all') {
    select.value = selectedCardId;
  }
}

function updatePaymentUI() {
  const isIncome = currentFormType === 'income';
  const isCard = !isIncome && entryMethodSelect.value === 'credit_card';
  document.getElementById('paymentFieldsRow').style.display = isIncome ? 'none' : 'grid';
  document.getElementById('entryCardGroup').style.display = isCard ? 'block' : 'none';
}

entryMethodSelect.addEventListener('change', updatePaymentUI);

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

  document.getElementById('entryDate').value = clampedDate(viewYear, viewMonth, today.getDate());
  entryMethodSelect.value = activeScreen === 'cards' ? 'credit_card' : 'pix_debit';
  setFormType(defaultType);
  entryModal.classList.add('open');
  setTimeout(() => document.getElementById('entryTitle').focus(), 100);
}

function openEditModal(id, kind) {
  entryForm.reset();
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
    document.getElementById('entryAmount').value = item.amount;
    document.getElementById('entryDate').value = item.date;
    entryMethodSelect.value = item.paymentMethod === 'credit_card' ? 'credit_card' : 'pix_debit';
    document.getElementById('endRecurringBtn').style.display = 'none';
    document.getElementById('deleteGroupBtn').style.display = item.groupId ? 'inline-flex' : 'none';
    setFormType(item.type);
  } else {
    const rec = state.recurring.find((r) => r.id === id);
    if (!rec) return;
    populateCardSelect(rec.cardId);
    document.getElementById('entryModalTitle').textContent = 'Editar Recorrência';
    document.getElementById('entryGroupId').value = '';
    document.getElementById('entryTitle').value = rec.title;
    document.getElementById('entryAmount').value = rec.amount;
    document.getElementById('entryDate').value = clampedDate(viewYear, viewMonth, rec.day);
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
  const amount = parseFloat(document.getElementById('entryAmount').value);
  const dateStr = document.getElementById('entryDate').value;

  const isIncome = currentFormType === 'income';
  const paymentMethod = isIncome ? 'account' : entryMethodSelect.value;
  const cardId = paymentMethod === 'credit_card' ? document.getElementById('entryCardId').value : null;

  if (!title || isNaN(amount) || amount <= 0 || !dateStr) return;
  const [y, m, d] = dateStr.split('-').map(Number);

  if (id) {
    if (kind === 'single') {
      const item = state.transactions.find((t) => t.id === id);
      if (item) {
        Object.assign(item, { title, amount, date: dateStr, paymentMethod, cardId });
        await putItem('transactions', item);
      }
    } else {
      const rec = state.recurring.find((r) => r.id === id);
      if (rec) {
        Object.assign(rec, { title, amount, day: d, paymentMethod, cardId });
        await putItem('recurring', rec);
      }
    }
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
          date: clampedDate(target.year, target.month, d),
          paid: paymentMethod === 'pix_debit' && installments === 1,
          groupId,
          installmentLabel: installments > 1 ? `${i + 1}/${installments}` : null
        });
      }
      state.transactions.push(...newItems);
      await putMany('transactions', newItems);
    } else {
      const tx = {
        id: uid(),
        title,
        amount,
        type: currentFormType,
        paymentMethod,
        cardId,
        date: dateStr,
        paid: false
      };
      state.transactions.push(tx);
      await putItem('transactions', tx);
    }
    showToast('Movimentação adicionada');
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
    rec.endMonth = getMonthKey(viewYear, viewMonth);
    await putItem('recurring', rec);
  }
  entryModal.classList.remove('open');
  showToast('Recorrência encerrada neste mês');
  render();
});

// Modal de Cartões
const cardModal = document.getElementById('cardModal');
const cardForm = document.getElementById('cardForm');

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
    const card = state.cards.find((c) => c.id === cardId);
    if (!card) return;
    document.getElementById('cardModalTitle').textContent = 'Editar Cartão';
    document.getElementById('cardNameInput').value = card.name;
    document.getElementById('cardLimitInput').value = card.limit;
    document.getElementById('cardDueDayInput').value = card.dueDay || 10;
    selectColor(card.color || '#171717');
    document.getElementById('deleteCardBtn').style.display = state.cards.length > 1 ? 'inline-flex' : 'none';
  } else {
    document.getElementById('cardModalTitle').textContent = 'Novo Cartão';
    document.getElementById('cardDueDayInput').value = 10;
    selectColor('#8b5cf6');
    document.getElementById('deleteCardBtn').style.display = 'none';
  }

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
  const dueDay = Math.min(31, Math.max(1, parseInt(document.getElementById('cardDueDayInput').value, 10) || 10));

  if (!name) return;

  if (id) {
    const card = state.cards.find((c) => c.id === id);
    if (card) {
      Object.assign(card, { name, limit, dueDay, color: selectedCardColor });
      await putItem('cards', card);
    }
  } else {
    const newCard = { id: uid(), name, limit, dueDay, color: selectedCardColor };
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
          <div style="font-size:0.74rem; color:var(--muted);">Limite ${formatBRL(c.limit)} • Vence dia ${c.dueDay || 10}</div>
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
  const next = addMonths(viewYear, viewMonth, 1);

  const sampleCards = [
    { id: 'c_nubank', name: 'Nubank', limit: 3500, dueDay: 10, color: '#8b5cf6' },
    { id: 'c_inter', name: 'Inter', limit: 2000, dueDay: 18, color: '#f97316' }
  ];

  const salaryId = uid();
  const sampleRecurring = [
    { id: salaryId, title: 'Salário', amount: 4800, type: 'income', paymentMethod: 'account', cardId: null, day: 5, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Aluguel', amount: 1650, type: 'bill', paymentMethod: 'pix_debit', cardId: null, day: 10, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Internet Fibra', amount: 119.90, type: 'bill', paymentMethod: 'pix_debit', cardId: null, day: 15, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Spotify Duo', amount: 27.90, type: 'subscription', paymentMethod: 'credit_card', cardId: 'c_nubank', day: 8, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Netflix', amount: 44.90, type: 'subscription', paymentMethod: 'credit_card', cardId: 'c_inter', day: 18, startMonth: currMonth, endMonth: null }
  ];

  const sampleTx = [
    { id: uid(), title: 'Freela Design', amount: 650.00, type: 'income', paymentMethod: 'account', cardId: null, date: clampedDate(viewYear, viewMonth, 20), paid: false },
    { id: uid(), title: 'Energia Elétrica', amount: 185.40, type: 'bill', paymentMethod: 'pix_debit', cardId: null, date: clampedDate(viewYear, viewMonth, 12), paid: true },
    { id: uid(), title: 'Supermercado', amount: 420.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_inter', date: clampedDate(viewYear, viewMonth, 5), paid: false },
    { id: uid(), title: 'Tênis Corrida', amount: 250.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', date: clampedDate(viewYear, viewMonth, 7), paid: false, groupId: 'demo', installmentLabel: '1/2' },
    { id: uid(), title: 'Tênis Corrida', amount: 250.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', date: clampedDate(next.year, next.month, 7), paid: false, groupId: 'demo', installmentLabel: '2/2' }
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
  await loadAllFromDB();
  render();
})();