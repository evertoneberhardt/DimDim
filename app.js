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
let activeTab = 'all';
let selectedCardFilter = 'all'; // 'all' ou card.id
let currentFormType = 'bill';
let selectedCardColor = '#171717';

// Popular select de parcelas (1x a 24x)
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

// Carregar Banco de Dados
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

  // Cria 1 cartão padrão se o banco estiver vazio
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

  if (selectedCardFilter !== 'all' && !state.cards.some((c) => c.id === selectedCardFilter)) {
    selectedCardFilter = 'all';
  }
}

// Montar itens do mês
function getMonthItems(year, month) {
  const mKey = getMonthKey(year, month);

  const singles = state.transactions
    .filter((t) => t.date.startsWith(mKey))
    .map((t) => {
      const isCard = t.paymentMethod === 'credit_card';
      const paid = isCard
        ? !!state.cardPaidInvoices[`${t.cardId}_${mKey}`]
        : !!t.paid;
      return { ...t, kind: 'single', isPaid: paid };
    });

  const recurrings = state.recurring
    .filter((r) => mKey >= r.startMonth && (!r.endMonth || mKey <= r.endMonth))
    .map((r) => {
      const isCard = r.paymentMethod === 'credit_card';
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

// Renderização Principal
function render() {
  const mDate = new Date(viewYear, viewMonth, 1);
  document.getElementById('monthLabel').textContent =
    mDate.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

  const mKey = getMonthKey(viewYear, viewMonth);
  const items = getMonthItems(viewYear, viewMonth);

  const totalMonth = items.reduce((acc, i) => acc + i.amount, 0);
  const cardItems = items.filter((i) => i.paymentMethod === 'credit_card');
  const cardTotal = cardItems.reduce((acc, i) => acc + i.amount, 0);

  const pendingTotal = items
    .filter((i) => !i.isPaid)
    .reduce((acc, i) => acc + i.amount, 0);

  document.getElementById('sumTotal').textContent = formatBRL(totalMonth);
  document.getElementById('sumPending').textContent = formatBRL(pendingTotal);
  document.getElementById('sumCard').textContent = formatBRL(cardTotal);

  renderCardSection(cardItems, mKey);
  renderList(items, cardItems);
}

function renderCardSection(cardItems, mKey) {
  const container = document.getElementById('cardPanelContainer');
  if (activeTab !== 'card') {
    container.innerHTML = '';
    return;
  }

  const filterBarHtml = `
    <div class="card-filter-bar">
      <button class="tab-btn ${selectedCardFilter === 'all' ? 'active' : ''}" data-card-filter="all">
        Todos (${state.cards.length})
      </button>
      ${state.cards.map((c) => `
        <button class="tab-btn ${selectedCardFilter === c.id ? 'active' : ''}" data-card-filter="${c.id}">
          <span class="dot" style="background:${c.color}"></span>
          ${escapeHtml(c.name)}
        </button>
      `).join('')}
      <button class="tab-btn" id="quickAddCardBtn">+ Cartão</button>
    </div>
  `;

  const cardsToShow = selectedCardFilter === 'all'
    ? state.cards
    : state.cards.filter((c) => c.id === selectedCardFilter);

  const panelsHtml = cardsToShow.map((card) => {
    const thisCardTotal = cardItems
      .filter((i) => (i.cardId || state.cards[0]?.id) === card.id)
      .reduce((acc, i) => acc + i.amount, 0);

    const invoiceKey = `${card.id}_${mKey}`;
    const isPaid = !!state.cardPaidInvoices[invoiceKey];
    const limit = Number(card.limit) || 0;
    const pct = limit > 0 ? Math.min(100, Math.round((thisCardTotal / limit) * 100)) : 0;

    return `
      <div class="card-panel">
        <div class="card-panel-top">
          <div>
            <div class="card-title-row">
              <span class="dot" style="background:${card.color}"></span>
              <span>${escapeHtml(card.name)}</span>
            </div>
            <div class="card-subtitle">Vence dia ${card.dueDay || 10} • ${isPaid ? 'Fatura Paga' : 'Em aberto'}</div>
            <div class="card-total">${formatBRL(thisCardTotal)}</div>
          </div>
          <div class="card-actions-inline">
            <button class="icon-btn" data-edit-card="${card.id}" title="Editar cartão" aria-label="Editar cartão">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
            </button>
            <button class="btn btn-sm ${isPaid ? 'btn-outline' : 'btn-primary'}" data-pay-invoice="${invoiceKey}">
              ${isPaid ? 'Reabrir' : 'Pagar Fatura'}
            </button>
          </div>
        </div>
        ${limit > 0 ? `
          <div class="progress-track">
            <div class="progress-fill ${pct >= 90 ? 'danger' : ''}" style="width:${pct}%; background:${card.color};"></div>
          </div>
          <div class="card-meta">
            <span>Uso: ${pct}%</span>
            <span>Limite: ${formatBRL(limit)}</span>
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  container.innerHTML = filterBarHtml + panelsHtml;

  container.querySelectorAll('[data-card-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedCardFilter = btn.dataset.cardFilter;
      render();
    });
  });

  document.getElementById('quickAddCardBtn')?.addEventListener('click', () => openCardModal());

  container.querySelectorAll('[data-edit-card]').forEach((btn) => {
    btn.addEventListener('click', () => openCardModal(btn.dataset.editCard));
  });

  container.querySelectorAll('[data-pay-invoice]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.payInvoice;
      state.cardPaidInvoices[key] = !state.cardPaidInvoices[key];
      await setKV('cardPaidInvoices', state.cardPaidInvoices);
      render();
    });
  });
}

function renderList(items, cardItems) {
  let filtered = items;
  if (activeTab === 'bill') filtered = items.filter((i) => i.type === 'bill');
  else if (activeTab === 'purchase') filtered = items.filter((i) => i.type === 'purchase');
  else if (activeTab === 'subscription') filtered = items.filter((i) => i.type === 'subscription');
  else if (activeTab === 'card') {
    filtered = selectedCardFilter === 'all'
      ? cardItems
      : cardItems.filter((i) => (i.cardId || state.cards[0]?.id) === selectedCardFilter);
  }

  const listEl = document.getElementById('itemsList');
  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <p>Nenhum lançamento encontrado neste mês.</p>
        <button class="btn btn-outline btn-sm" id="emptyAddBtn">+ Adicionar lançamento</button>
      </div>
    `;
    document.getElementById('emptyAddBtn').addEventListener('click', openNewModal);
    return;
  }

  const todayStr = todayISO();
  const typeNames = { bill: 'Conta', purchase: 'Compra', subscription: 'Assinatura' };

  listEl.innerHTML = filtered.map((item) => {
    const isCard = item.paymentMethod === 'credit_card';
    const card = isCard ? getCardById(item.cardId) : null;
    const isLate = !item.isPaid && !isCard && item.date < todayStr;
    const subBadges = [];

    subBadges.push(`<span>${formatDateBR(item.date)}</span>`);
    subBadges.push(`<span class="badge">${typeNames[item.type]}</span>`);
    if (item.kind === 'recurring') subBadges.push(`<span class="badge">Mensal</span>`);
    if (item.installmentLabel) subBadges.push(`<span class="badge">${item.installmentLabel}</span>`);
    if (isCard && card) {
      subBadges.push(`<span class="badge"><span class="dot" style="background:${card.color}"></span>${escapeHtml(card.name)}</span>`);
    }
    if (isLate) subBadges.push(`<span class="badge late">Atrasada</span>`);
    if (isCard && item.isPaid) subBadges.push(`<span class="badge paid-badge">Fatura paga</span>`);

    const leftControl = isCard
      ? `<div class="card-dot-badge" title="${escapeHtml(card.name)}"><span class="dot" style="background:${card.color}"></span></div>`
      : `<button class="check-btn ${item.isPaid ? 'checked' : ''}" data-toggle-id="${item.id}" data-kind="${item.kind}" aria-label="Marcar como pago">
          ${item.isPaid ? '&#10003;' : ''}
         </button>`;

    return `
      <div class="item-row ${item.isPaid ? 'is-paid' : ''}">
        ${leftControl}
        <div class="item-info" data-edit-id="${item.id}" data-kind="${item.kind}">
          <div class="item-title">${escapeHtml(item.title)}</div>
          <div class="item-sub">${subBadges.join('')}</div>
        </div>
        <div class="item-amount" data-edit-id="${item.id}" data-kind="${item.kind}">${formatBRL(item.amount)}</div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-toggle-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePaid(btn.dataset.toggleId, btn.dataset.kind);
    });
  });

  listEl.querySelectorAll('[data-edit-id]').forEach((el) => {
    el.addEventListener('click', () => openEditModal(el.dataset.editId, el.dataset.kind));
  });
}

async function togglePaid(id, kind) {
  if (kind === 'single') {
    const tx = state.transactions.find((t) => t.id === id);
    if (tx) {
      tx.paid = !tx.paid;
      await putItem('transactions', tx);
    }
  } else {
    const mKey = getMonthKey(viewYear, viewMonth);
    const key = `${id}_${mKey}`;
    state.recurringPaid[key] = !state.recurringPaid[key];
    await setKV('recurringPaid', state.recurringPaid);
  }
  render();
}

// Navegação de Mês e Abas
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

document.getElementById('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-btn');
  if (!btn) return;
  document.querySelectorAll('#tabs .tab-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  activeTab = btn.dataset.tab;
  render();
});

// Modal de Lançamentos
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
  } else if (selectedCardFilter !== 'all') {
    select.value = selectedCardFilter;
  }
}

function updatePaymentUI() {
  const isCard = entryMethodSelect.value === 'credit_card';
  document.getElementById('entryCardGroup').style.display = isCard ? 'block' : 'none';
}

entryMethodSelect.addEventListener('change', updatePaymentUI);

function setFormType(type) {
  currentFormType = type;
  document.querySelectorAll('#typeSegmented .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.type === type);
  });

  const isEdit = !!document.getElementById('entryId').value;
  document.getElementById('entryDateLabel').textContent =
    type === 'bill' ? 'Vencimento' : (type === 'subscription' ? 'Dia da Cobrança' : 'Data da Compra');

  document.getElementById('installmentsGroup').style.display =
    type === 'purchase' && !isEdit ? 'block' : 'none';

  document.getElementById('recurringBillGroup').style.display =
    type === 'bill' && !isEdit ? 'block' : 'none';

  if (type === 'subscription' && !isEdit) {
    entryMethodSelect.value = 'credit_card';
  }
  updatePaymentUI();
}

document.getElementById('typeSegmented').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (btn) setFormType(btn.dataset.type);
});

function openNewModal() {
  entryForm.reset();
  populateCardSelect();
  document.getElementById('entryId').value = '';
  document.getElementById('entryKind').value = '';
  document.getElementById('entryModalTitle').textContent = 'Novo Lançamento';
  document.getElementById('typeSelectorGroup').style.display = 'block';
  document.getElementById('deleteEntryBtn').style.display = 'none';
  document.getElementById('endRecurringBtn').style.display = 'none';

  const defaultType = ['bill', 'purchase', 'subscription'].includes(activeTab) ? activeTab : 'bill';
  document.getElementById('entryDate').value = clampedDate(viewYear, viewMonth, today.getDate());
  entryMethodSelect.value = activeTab === 'card' ? 'credit_card' : 'pix_debit';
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
  document.getElementById('recurringBillGroup').style.display = 'none';
  document.getElementById('deleteEntryBtn').style.display = 'inline-flex';

  if (kind === 'single') {
    const item = state.transactions.find((t) => t.id === id);
    if (!item) return;
    populateCardSelect(item.cardId);
    document.getElementById('entryModalTitle').textContent = 'Editar Lançamento';
    document.getElementById('entryTitle').value = item.title;
    document.getElementById('entryAmount').value = item.amount;
    document.getElementById('entryDate').value = item.date;
    entryMethodSelect.value = item.paymentMethod;
    document.getElementById('endRecurringBtn').style.display = 'none';
    setFormType(item.type);
  } else {
    const rec = state.recurring.find((r) => r.id === id);
    if (!rec) return;
    populateCardSelect(rec.cardId);
    document.getElementById('entryModalTitle').textContent = 'Editar Recorrência';
    document.getElementById('entryTitle').value = rec.title;
    document.getElementById('entryAmount').value = rec.amount;
    document.getElementById('entryDate').value = clampedDate(viewYear, viewMonth, rec.day);
    entryMethodSelect.value = rec.paymentMethod;
    document.getElementById('endRecurringBtn').style.display = 'inline-flex';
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
  const paymentMethod = entryMethodSelect.value;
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
  } else {
    const isFixedBill = currentFormType === 'bill' && document.getElementById('entryFixedBill').checked;

    if (currentFormType === 'subscription' || isFixedBill) {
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
        type: 'bill',
        paymentMethod,
        cardId,
        date: dateStr,
        paid: false
      };
      state.transactions.push(tx);
      await putItem('transactions', tx);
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
  render();
});

// Modal de Cartões (CRUD de Cartões)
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
  }

  cardModal.classList.remove('open');
  renderCardsInSettings();
  render();
});

document.getElementById('deleteCardBtn').addEventListener('click', async () => {
  if (state.cards.length <= 1) return;
  const id = document.getElementById('cardIdInput').value;
  state.cards = state.cards.filter((c) => c.id !== id);
  await deleteItem('cards', id);
  if (selectedCardFilter === id) selectedCardFilter = 'all';
  cardModal.classList.remove('open');
  renderCardsInSettings();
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

  const sampleRecurring = [
    { id: uid(), title: 'Aluguel', amount: 1650, type: 'bill', paymentMethod: 'pix_debit', cardId: null, day: 10, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Internet Fibra', amount: 119.90, type: 'bill', paymentMethod: 'pix_debit', cardId: null, day: 15, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Spotify Duo', amount: 27.90, type: 'subscription', paymentMethod: 'credit_card', cardId: 'c_nubank', day: 8, startMonth: currMonth, endMonth: null },
    { id: uid(), title: 'Netflix', amount: 44.90, type: 'subscription', paymentMethod: 'credit_card', cardId: 'c_inter', day: 18, startMonth: currMonth, endMonth: null }
  ];

  const sampleTx = [
    { id: uid(), title: 'Energia Elétrica', amount: 185.40, type: 'bill', paymentMethod: 'pix_debit', cardId: null, date: clampedDate(viewYear, viewMonth, 12), paid: true },
    { id: uid(), title: 'Supermercado', amount: 420.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_inter', date: clampedDate(viewYear, viewMonth, 5), paid: false },
    { id: uid(), title: 'Tênis Corrida', amount: 250.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', date: clampedDate(viewYear, viewMonth, 7), paid: false, groupId: 'demo', installmentLabel: '1/2' },
    { id: uid(), title: 'Tênis Corrida', amount: 250.00, type: 'purchase', paymentMethod: 'credit_card', cardId: 'c_nubank', date: clampedDate(next.year, next.month, 7), paid: false, groupId: 'demo', installmentLabel: '2/2' }
  ];

  await clearAllData();
  await putMany('cards', sampleCards);
  await putMany('recurring', sampleRecurring);
  await putMany('transactions', sampleTx);
  await loadAllFromDB();

  settingsModal.classList.remove('open');
  render();
});

document.getElementById('clearAllBtn').addEventListener('click', async () => {
  if (confirm('Deseja apagar todo o banco de dados local?')) {
    await clearAllData();
    await loadAllFromDB();
    settingsModal.classList.remove('open');
    render();
  }
});

// Inicialização
(async function init() {
  initTheme();
  await loadAllFromDB();
  render();
})();