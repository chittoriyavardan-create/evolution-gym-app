const SUPABASE_URL = 'https://xujlajrqdutafkzekcfu.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh1amxhanJxZHV0YWZremVrY2Z1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY0ODk5MTQsImV4cCI6MjExMjA2NTkxNH0.RDX4ispedB9yw1Kdgr00H8MkKdBbWBX7GU2RmCVnCAk';

const { createClient } = window.SupabaseBundle;
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
    storageKey: 'evo-gym-auth-v1'
  }
});

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
const dateToday = () => {
  const d = new Date();
  const offset = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - offset).toISOString().slice(0, 10);
};
const daysBetween = (aIso, bIso) => {
  const a = new Date(aIso + 'T00:00:00');
  const b = new Date(bIso + 'T00:00:00');
  return Math.round((b - a) / 86400000);
};
const expired = (d) => Boolean(d && d < dateToday());

let currentUser = null;
let data = { members: [], payments: [] };
let pendingCount = 0;
let syncing = false;
let toastTimer = null;

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.style.display = 'none';
  }, 2800);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

/* ---------- IndexedDB Offline Cache & Sync Queue ---------- */
const IDB_NAME = 'evo_gym_prod_db';
const IDB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('cache')) {
        db.createObjectStore('cache', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('queue')) {
        db.createObjectStore('queue', { keyPath: 'opId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetCache(userId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cache', 'readonly');
    const req = tx.objectStore('cache').get(`snapshot:${userId}`);
    req.onsuccess = () => resolve(req.result || { members: [], payments: [] });
    req.onerror = () => reject(req.error);
  });
}

async function idbSaveCache(userId, members, payments) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cache', 'readwrite');
    tx.objectStore('cache').put({
      key: `snapshot:${userId}`,
      members,
      payments,
      syncedAt: new Date().toISOString()
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbClearCache(userId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cache', 'readwrite');
    tx.objectStore('cache').delete(`snapshot:${userId}`);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbEnqueue(op) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').put(op);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetQueue(userId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readonly');
    const req = tx.objectStore('queue').getAll();
    req.onsuccess = () => {
      const items = (req.result || []).filter((x) => x.userId === userId);
      items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

async function idbRemoveQueueItem(opId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').delete(opId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- Sync Status & Supabase Cloud Sync ---------- */
function updateSyncBadge() {
  const badge = $('#syncBadge');
  const text = $('#syncText');
  badge.classList.remove('live', 'offline', 'syncing');

  if (syncing) {
    badge.classList.add('syncing');
    text.textContent = 'SYNCING…';
    return;
  }
  if (!navigator.onLine) {
    badge.classList.add('offline');
    text.textContent = pendingCount ? `OFFLINE · ${pendingCount} QUEUED` : 'OFFLINE · CACHED';
    return;
  }
  if (pendingCount > 0) {
    badge.classList.add('offline');
    text.textContent = `PENDING · ${pendingCount} QUEUED`;
    return;
  }
  badge.classList.add('live');
  text.textContent = 'LIVE SYNC';
}

function isNetworkFailure(error) {
  if (!navigator.onLine) return true;
  const msg = String(error?.message || error || '').toLowerCase();
  return msg.includes('failed to fetch') || msg.includes('network') || msg.includes('load failed');
}

async function flushOfflineQueue() {
  if (!currentUser) return true;
  const queue = await idbGetQueue(currentUser.id);
  pendingCount = queue.length;
  updateSyncBadge();
  if (!queue.length || !navigator.onLine) return queue.length === 0;

  for (const op of queue) {
    let res;
    if (op.type === 'insert_member') {
      res = await supabase.from('evo_members').upsert(op.payload, { onConflict: 'id' });
    } else if (op.type === 'delete_member') {
      res = await supabase.from('evo_members').delete().eq('id', op.payload.id).eq('user_id', currentUser.id);
    } else if (op.type === 'insert_payment') {
      res = await supabase.from('evo_payments').upsert(op.payload, { onConflict: 'id' });
    }

    if (res?.error) {
      if (isNetworkFailure(res.error)) {
        return false;
      }
      console.error('Sync operation failed:', op, res.error);
      toast(`Sync warning: ${res.error.message}`);
      return false;
    }
    await idbRemoveQueueItem(op.opId);
    pendingCount = Math.max(0, pendingCount - 1);
    updateSyncBadge();
  }
  return true;
}

async function pullFromSupabase() {
  if (!currentUser || !navigator.onLine) return;
  const [mRes, pRes] = await Promise.all([
    supabase.from('evo_members').select('*').order('created_at', { ascending: true }),
    supabase.from('evo_payments').select('*').order('created_at', { ascending: true })
  ]);
  if (mRes.error) throw mRes.error;
  if (pRes.error) throw pRes.error;

  data = {
    members: mRes.data || [],
    payments: pRes.data || []
  };
  await idbSaveCache(currentUser.id, data.members, data.payments);
}

async function syncNow(silent = false) {
  if (!currentUser || syncing) return;
  syncing = true;
  updateSyncBadge();
  try {
    const flushed = await flushOfflineQueue();
    if (flushed && navigator.onLine) {
      await pullFromSupabase();
      if (!silent) toast('Synced with Supabase cloud.');
    } else if (!silent) {
      toast('Saved offline. Will auto-sync when online.');
    }
  } catch (err) {
    if (!isNetworkFailure(err)) {
      console.error(err);
      if (!silent) toast(`Sync error: ${err.message}`);
    }
  } finally {
    const remaining = await idbGetQueue(currentUser.id);
    pendingCount = remaining.length;
    syncing = false;
    updateSyncBadge();
    render();
  }
}

/* ---------- UI Navigation & Rendering ---------- */
function go(page) {
  $$('.page').forEach((x) => x.classList.toggle('active', x.id === page));
  $$('.nav').forEach((x) => x.classList.toggle('active', x.dataset.page === page));
  window.scrollTo(0, 0);
}
$$('.nav').forEach((b) => (b.onclick = () => go(b.dataset.page)));
$$('[data-goto]').forEach((b) => (b.onclick = () => go(b.dataset.goto)));

function getDueBalance(member) {
  const paid = data.payments
    .filter((p) => p.member_id === member.id)
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);
  return Math.max(0, Number(member.monthly_fee || 0) - paid);
}

function getDueAlertMeta(member) {
  const today = dateToday();
  const delta = daysBetween(today, member.expires_on);
  const due = getDueBalance(member);
  const needsAlert = delta <= 2 || due > 0;
  if (!needsAlert) return null;

  let badgeClass = 'soon';
  let label = `Balance due`;
  if (delta < 0) {
    badgeClass = 'expired';
    label = `Overdue by ${Math.abs(delta)}d`;
  } else if (delta === 0) {
    badgeClass = 'expired';
    label = 'Due today';
  } else if (delta === 1) {
    badgeClass = 'soon';
    label = 'Due in 1 day';
  } else if (delta === 2) {
    badgeClass = 'soon';
    label = 'Due in 2 days';
  }

  return { delta, due, badgeClass, label };
}

function render() {
  const collected = data.payments.reduce((s, p) => s + Number(p.amount || 0), 0);
  const dues = data.members.reduce((s, m) => s + getDueBalance(m), 0);

  $('#totalMembers').textContent = data.members.length;
  $('#totalCollected').textContent = money(collected);
  $('#pendingFees').textContent = money(dues);
  $('#activeMembers').textContent = data.members.filter((m) => !expired(m.expires_on)).length;
  $('#feesCollected').textContent = money(collected);
  $('#paymentCount').textContent = data.payments.length;
  $('#memberCount').textContent = `${data.members.length} members`;

  // 2-Day Dues & Renewal Alerts
  const alerts = data.members
    .map((m) => ({ member: m, meta: getDueAlertMeta(m) }))
    .filter((x) => x.meta !== null)
    .sort((a, b) => a.meta.delta - b.meta.delta);

  $('#dueAlertBadge').textContent = alerts.length;
  $('#dueAlertRows').innerHTML = alerts.length
    ? alerts.map(({ member: m, meta }) => `
      <tr>
        <td data-label="MEMBER"><div><strong>${esc(m.full_name)}</strong><br><small class="muted">${esc(m.plan)}</small></div></td>
        <td data-label="PHONE">${esc(m.phone)}</td>
        <td data-label="ALERT"><div><span class="pill ${meta.badgeClass}">${esc(meta.label)}</span><br><small class="muted">Exp: ${esc(m.expires_on)}</small></div></td>
        <td data-label="DUE"><strong>${money(meta.due > 0 ? meta.due : m.monthly_fee)}</strong></td>
        <td data-label="REMINDER"><button class="wa-btn" type="button" onclick="whatsapp('${m.id}')">📲 WhatsApp Remind</button></td>
      </tr>
    `).join('')
    : '<tr><td colspan="5" class="empty">All caught up! No dues or renewals in the next 2 days.</td></tr>';

  // Members table
  const q = ($('#search').value || '').toLowerCase();
  const memberRows = data.members.filter((m) => (m.full_name + ' ' + m.phone).toLowerCase().includes(q));
  $('#memberRows').innerHTML = memberRows.length
    ? memberRows.map((m) => `
      <tr>
        <td data-label="MEMBER"><strong>${esc(m.full_name)}</strong></td>
        <td data-label="PHONE">${esc(m.phone)}</td>
        <td data-label="PLAN">${esc(m.plan)}</td>
        <td data-label="FEE">${money(m.monthly_fee)}</td>
        <td data-label="EXPIRY">${esc(m.expires_on)}</td>
        <td data-label="ACTION">
          <div class="action-group">
            <button class="action-link wa" type="button" onclick="whatsapp('${m.id}')">WhatsApp</button>
            <button class="action-link pay" type="button" onclick="quickPay('${m.id}')">Pay</button>
            <button class="action-link" type="button" onclick="removeMember('${m.id}')">Delete</button>
          </div>
        </td>
      </tr>
    `).join('')
    : '<tr><td colspan="6" class="empty">No matching members.</td></tr>';

  // Recent members
  $('#recentRows').innerHTML = data.members.slice(-5).reverse().map((m) => `
    <tr>
      <td data-label="MEMBER"><strong>${esc(m.full_name)}</strong></td>
      <td data-label="PHONE">${esc(m.phone)}</td>
      <td data-label="JOINED">${esc(m.joined_on)}</td>
      <td data-label="STATUS"><span class="pill ${expired(m.expires_on) ? 'expired' : ''}">${expired(m.expires_on) ? 'Expired' : 'Active'}</span></td>
    </tr>
  `).join('') || '<tr><td colspan="4" class="empty">No members yet. Add your first member.</td></tr>';

  // Payment history
  $('#paymentRows').innerHTML = data.payments.slice().reverse().map((p) => {
    const m = data.members.find((x) => x.id === p.member_id);
    return `
      <tr>
        <td data-label="DATE">${esc(p.paid_on)}</td>
        <td data-label="MEMBER"><strong>${esc(m?.full_name || 'Deleted member')}</strong></td>
        <td data-label="AMOUNT"><strong>${money(p.amount)}</strong></td>
        <td data-label="NOTE">${esc(p.note || '—')}</td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="4" class="empty">No payments recorded.</td></tr>';

  $('#paymentMember').innerHTML = data.members
    .map((m) => `<option value="${m.id}">${esc(m.full_name)} — ${esc(m.phone)}</option>`)
    .join('');
}

/* ---------- Member & Payment Actions ---------- */
const PLAN_DAYS = { Monthly: 30, Quarterly: 90, 'Half-yearly': 180, Yearly: 365 };

function computeExpiry(joinedStr, plan) {
  const base = joinedStr ? new Date(joinedStr + 'T00:00:00') : new Date();
  const days = PLAN_DAYS[plan] || 30;
  base.setDate(base.getDate() + days);
  const offset = base.getTimezoneOffset() * 60000;
  return new Date(base.getTime() - offset).toISOString().slice(0, 10);
}

function updateAutoExpiry() {
  const joined = $('#memberJoined').value || dateToday();
  const plan = $('#memberPlan').value;
  $('#memberExpiry').value = computeExpiry(joined, plan);
}

$('#memberPlan').onchange = updateAutoExpiry;
$('#memberJoined').onchange = updateAutoExpiry;

function openMember() {
  $('#memberForm').reset();
  $('#memberForm').elements.joined.value = dateToday();
  updateAutoExpiry();
  $('#memberDialog').showModal();
}

function openPayment(preselectId) {
  if (!data.members.length) {
    toast('Add a member before recording payment.');
    return;
  }
  $('#paymentForm').reset();
  $('#paymentForm').elements.date.value = dateToday();
  if (preselectId) {
    $('#paymentMember').value = preselectId;
  }
  $('#paymentDialog').showModal();
}

$('#addTop').onclick = $('#addMemberBtn').onclick = openMember;
$('#recordTop').onclick = () => openPayment();
$('#recordDueQuick').onclick = () => openPayment();
$$('[data-close]').forEach((b) => (b.onclick = () => b.closest('dialog').close()));
$$('dialog').forEach((d) => {
  d.addEventListener('click', (e) => {
    if (e.target === d) d.close();
  });
});

$('#memberForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  const f = new FormData(e.target);
  const nowIso = new Date().toISOString();
  const member = {
    id: crypto.randomUUID(),
    user_id: currentUser.id,
    full_name: f.get('name').trim(),
    phone: f.get('phone').trim(),
    plan: f.get('plan'),
    monthly_fee: Number(f.get('fee')),
    joined_on: f.get('joined'),
    expires_on: f.get('expiry'),
    created_at: nowIso,
    updated_at: nowIso
  };

  data.members.push(member);
  await idbSaveCache(currentUser.id, data.members, data.payments);
  await idbEnqueue({
    opId: crypto.randomUUID(),
    userId: currentUser.id,
    type: 'insert_member',
    payload: member,
    createdAt: nowIso
  });

  $('#memberDialog').close();
  render();
  toast(navigator.onLine ? 'Member saved to cloud.' : 'Member queued offline.');
  await syncNow(true);
};

$('#paymentForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  const f = new FormData(e.target);
  const nowIso = new Date().toISOString();
  const payment = {
    id: crypto.randomUUID(),
    user_id: currentUser.id,
    member_id: f.get('member'),
    amount: Number(f.get('amount')),
    paid_on: f.get('date'),
    note: String(f.get('note') || '').trim() || null,
    created_at: nowIso
  };

  data.payments.push(payment);
  await idbSaveCache(currentUser.id, data.members, data.payments);
  await idbEnqueue({
    opId: crypto.randomUUID(),
    userId: currentUser.id,
    type: 'insert_payment',
    payload: payment,
    createdAt: nowIso
  });

  $('#paymentDialog').close();
  render();
  toast(navigator.onLine ? 'Payment saved to cloud.' : 'Payment queued offline.');
  await syncNow(true);
};

$('#search').oninput = render;

window.quickPay = (id) => openPayment(id);

window.removeMember = async (id) => {
  if (!currentUser) return;
  if (!confirm('Delete this member? Associated payment records will also be removed.')) return;
  const nowIso = new Date().toISOString();
  data.members = data.members.filter((m) => m.id !== id);
  data.payments = data.payments.filter((p) => p.member_id !== id);
  await idbSaveCache(currentUser.id, data.members, data.payments);
  await idbEnqueue({
    opId: crypto.randomUUID(),
    userId: currentUser.id,
    type: 'delete_member',
    payload: { id },
    createdAt: nowIso
  });
  render();
  toast(navigator.onLine ? 'Member deleted.' : 'Delete queued offline.');
  await syncNow(true);
};

window.whatsapp = (id) => {
  const m = data.members.find((x) => x.id === id);
  if (!m) return;
  const due = getDueBalance(m);
  const amountDue = due > 0 ? due : Number(m.monthly_fee || 0);
  const digits = m.phone.replace(/\D/g, '');
  const waDigits = digits.length === 10 ? `91${digits}` : digits;
  const msg = `Hello ${m.full_name}, this is Evolution Gym. Your ${m.plan} membership fee of ${money(amountDue)} is due (Expiry: ${m.expires_on}). Please pay on time to continue uninterrupted workouts. Thank you!`;
  const url = `https://wa.me/${waDigits}?text=${encodeURIComponent(msg)}`;
  const win = window.open(url, '_blank');
  if (!win) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
};

/* ---------- Authentication Flow ---------- */
function showAuthScreen() {
  $('#authScreen').hidden = false;
  $('#appShell').hidden = true;
}

async function enterDashboard(user) {
  currentUser = user;
  $('#adminEmailLabel').textContent = user.email || 'Admin';
  $('#authScreen').hidden = true;
  $('#appShell').hidden = false;

  const cached = await idbGetCache(user.id);
  data = {
    members: cached.members || [],
    payments: cached.payments || []
  };
  const queued = await idbGetQueue(user.id);
  pendingCount = queued.length;
  updateSyncBadge();
  render();
  await syncNow(true);
}

$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#authError');
  const btn = $('#loginBtn');
  errEl.hidden = true;
  btn.disabled = true;
  btn.textContent = 'Signing in…';

  try {
    const email = $('#loginEmail').value.trim();
    const password = $('#loginPassword').value;
    const { data: authData, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    if (!authData?.user) throw new Error('Unable to establish session.');
    $('#loginPassword').value = '';
    await enterDashboard(authData.user);
  } catch (err) {
    errEl.textContent = err.message || 'Invalid email or password.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In';
  }
};

$('#signOutBtn').onclick = async () => {
  const prevUserId = currentUser?.id;
  await supabase.auth.signOut();
  if (prevUserId) {
    await idbClearCache(prevUserId).catch(() => {});
  }
  currentUser = null;
  data = { members: [], payments: [] };
  pendingCount = 0;
  showAuthScreen();
  toast('Signed out.');
};

$('#syncNowBtn').onclick = () => syncNow(false);

window.addEventListener('online', () => {
  updateSyncBadge();
  syncNow(false);
});
window.addEventListener('offline', () => {
  updateSyncBadge();
  toast('Offline mode — changes are queued safely.');
});

supabase.auth.onAuthStateChange((event, session) => {
  if (event === 'SIGNED_OUT' || !session?.user) {
    if (currentUser) {
      currentUser = null;
      showAuthScreen();
    }
  } else if (event === 'TOKEN_REFRESHED' && session?.user) {
    currentUser = session.user;
  }
});

(async function bootstrap() {
  updateSyncBadge();
  const { data: sessionData } = await supabase.auth.getSession();
  if (sessionData?.session?.user) {
    await enterDashboard(sessionData.session.user);
  } else {
    showAuthScreen();
  }
})();

/* ---------- PWA Install & Service Worker ---------- */
let deferredPrompt;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  $('#installBtn').hidden = false;
});
$('#installBtn').onclick = async () => {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    $('#installBtn').hidden = true;
  }
};
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {});
    if (hadController) {
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!reloaded) {
          reloaded = true;
          location.reload();
        }
      });
    }
  });
}
