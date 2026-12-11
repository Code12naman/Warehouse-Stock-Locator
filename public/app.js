(() => {
  const app = document.getElementById('app');
  const state = {
    user: null, route: 'find', layout: { buildings: [] }, results: [], suggestions: [],
    selectedRackId: null, selectedSlot: null, selectedResult: null, focusFloorId: null,
    historyFloorId: null, historyAt: '', historyLayout: null, timeline: [], searchTimer: null,
    detailTab: 'location', buildingFilter: '', floorFilter: '', colorFilter: '', stockFilter: 'all',
    pendingBox: null, statusMessage: '', statusType: '', manageSelection: null, confirmAction: null,
    boxDialog: null, passwordDialog: null, newUserOpen: false, newBuildingOpen: false,
    shortcutsOpen: false, printBox: null, manageExpanded: new Set(),
    crewUsers: null,
    theme: ['light', 'dark'].includes(localStorage.getItem('stock-locator-theme'))
      ? localStorage.getItem('stock-locator-theme') : 'auto'
  };
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const allFloors = (layout = state.layout) => (layout.buildings || []).flatMap((building) =>
    (building.floors || []).map((floor) => ({ ...floor, building })));
  const allRacks = (floor) => floor.racks || [];

  function showToast(message, type = 'success') {
    state.statusMessage = message;
    state.statusType = type;
    const status = document.getElementById('toast');
    if (status) {
      status.textContent = message;
      status.className = `status-line ${type}`;
    }
  }
  function clearStatus() {
    state.statusMessage = '';
    state.statusType = '';
  }
  function updateTitle(title) {
    document.title = `${title} — Stock Locator`;
  }
  async function api(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
    });
    const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 && state.user) {
        state.user = null;
        renderAuth('login', 'Your session expired. Sign in again.');
      }
      const error = new Error(data.error || `Request failed (${response.status}).`);
      error.status = response.status;
      error.retryAfter = Number(response.headers.get('Retry-After')) || 0;
      throw error;
    }
    return data;
  }
  const json = (method, body) => ({ method, body: JSON.stringify(body || {}) });
  function handleError(error) { showToast(error.message, 'error'); }
  function navigate(route) {
    clearStatus();
    const hash = `#${route}`;
    if (location.hash === hash) refreshPage();
    else location.hash = hash;
  }
  function currentRoute() {
    const route = location.hash.replace(/^#\/?/, '').split('/')[0];
    return ['find', 'manage', 'history', 'crew'].includes(route) ? route : 'find';
  }
  async function start() {
    try {
      const status = await api('/api/auth/setup');
      if (status.setupRequired) return renderAuth('setup');
      try {
        const data = await api('/api/auth/me');
        state.user = data.user;
        if (state.user.must_change_pw) return renderAuth('password');
        state.route = location.hash ? currentRoute() : String(data.lastRoute || '#find').replace(/^#/, '');
        if (!location.hash) location.hash = state.route;
        await refreshPage();
      } catch (error) {
        if (error.status !== 401) throw error;
        renderAuth('login');
      }
    } catch (error) { renderAuth('login', error.message); }
  }
  async function refreshLayout() {
    const data = await api('/api/layout');
    state.layout = data;
    const floors = allFloors();
    if (!floors.some((floor) => floor.id === state.focusFloorId)) state.focusFloorId = floors[0]?.id || null;
    if (!floors.some((floor) => floor.id === state.historyFloorId)) state.historyFloorId = floors[0]?.id || null;
  }
  async function refreshPage() {
    if (!state.user) return;
    state.route = currentRoute();
    try {
      await refreshLayout();
      restoreWorkspaceSelection();
      if ((state.route === 'crew' && state.user.role !== 'admin') ||
        (state.route === 'manage' && state.user.role === 'viewer')) state.route = 'find';
      renderShell();
      if (state.route === 'crew') await loadCrew();
      if (state.route === 'history' && allFloors().length) {
        state.historyAt = state.historyAt || localDateTime();
        await loadHistory();
      }
    } catch (error) { handleError(error); }
  }
  window.addEventListener('hashchange', () => {
    if (!state.user) return;
    clearStatus();
    api('/api/auth/route', json('POST', { route: location.hash || '#find' })).catch(() => {});
    refreshPage();
  });

  function restoreWorkspaceSelection() {
    const floorMatch = location.hash.match(/^#find\/floor\/(\d+)$/);
    if (floorMatch) {
      const floor = allFloors().find((entry) => entry.id === Number(floorMatch[1]));
      if (floor) {
        state.focusFloorId = floor.id;
        state.selectedRackId = null;
        state.selectedSlot = null;
      }
      return;
    }
    const match = location.hash.match(/^#find(?:\/rack\/(\d+)(?:\/slot\/(\d+)\/(\d+))?)?$/);
    if (!match || !match[1]) return;
    const rackId = Number(match[1]);
    const floor = allFloors().find((entry) => entry.racks.some((rack) => rack.id === rackId));
    const rack = floor?.racks.find((entry) => entry.id === rackId);
    if (!rack) return;
    state.focusFloorId = floor.id;
    state.selectedRackId = rackId;
    if (match[2] && match[3] && rack.levels.some((entry) => entry.id === Number(match[2])) &&
      rack.columns.some((entry) => entry.id === Number(match[3]))) {
      state.selectedSlot = { rackId, levelId: Number(match[2]), columnId: Number(match[3]) };
    } else {
      state.selectedSlot = null;
    }
  }

  function allStockResults(floors) {
    const grouped = new Map();
    floors.forEach((floor) => floor.racks.forEach((rack) => rack.boxes.forEach((box) => {
      const key = [box.item_name, box.size, box.color].map((value) => String(value || '').normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').toLowerCase()).join('\u0000');
      let result = grouped.get(key);
      if (!result) {
        result = { item_name: box.item_name, size: box.size, color: box.color, quantity: 0, locations: [] };
        grouped.set(key, result);
      }
      result.quantity += box.quantity;
      result.locations.push({
        box_id: box.id, box_code: box.box_code, quantity: box.quantity,
        location_code: formatLocationText(floor, rack, rack.levels.find((level) => level.id === box.level_id),
          rack.columns.find((column) => column.id === box.column_id)),
        building_id: floor.building.id, floor_id: floor.id, rack_id: rack.id,
        level_id: box.level_id, column_id: box.column_id
      });
    })));
    return [...grouped.values()].map((result, index) => ({ ...result, result_number: index + 1 }));
  }

  function persistWorkspaceSelection() {
    const route = state.selectedRackId
      ? `#find/rack/${state.selectedRackId}${state.selectedSlot ? `/slot/${state.selectedSlot.levelId}/${state.selectedSlot.columnId}` : ''}`
      : state.focusFloorId ? `#find/floor/${state.focusFloorId}` : '#find';
    if (location.hash !== route) window.history.replaceState(null, '', route);
    api('/api/auth/route', json('POST', { route })).catch(handleError);
  }

  function renderAuth(mode, message = '') {
    const setup = mode === 'setup';
    const password = mode === 'password';
    const title = setup ? 'Create administrator account' : password ? 'Change password' : 'Sign in';
    const copy = setup
      ? 'No accounts exist yet. This account will have full admin access.'
      : password ? 'Your password was set by an administrator. Choose a new one (min. 10 characters).' : '';
    updateTitle(password ? 'Change password' : setup ? 'Setup' : 'Sign in');
    app.innerHTML = `
      <main class="auth-wrap"><section class="auth-card" aria-labelledby="auth-title">
        <div class="auth-brand">Stock Locator</div>
        <h1 id="auth-title">${title}</h1>
        ${copy ? `<p class="auth-copy">${copy}</p>` : ''}
        <form class="auth-form" id="auth-form">
          ${setup || !password ? `<div class="field"><label for="username">${setup ? 'Administrator username' : 'Username'} <span class="required">*</span></label><input id="username" name="username" autocomplete="username" required minlength="3" maxlength="32"></div>` : ''}
          ${password ? '<div class="field"><label for="currentPassword">Current password <span class="required">*</span></label><input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" required></div>' : ''}
          ${password ? '' : `<div class="field"><label for="password">Password <span class="required">*</span></label><input id="password" name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" minlength="10" required></div>`}
          ${password ? '<div class="field"><label for="newPassword">New password <span class="required">*</span></label><input id="newPassword" name="newPassword" type="password" autocomplete="new-password" minlength="10" required></div>' : ''}
          <div class="auth-message" id="auth-message">${escapeHtml(message)}</div>
          <button class="button primary" type="submit">${setup ? 'Create account' : password ? 'Save password' : 'Sign in'}</button>
        </form>
        <footer class="auth-version">v1.0.0</footer>
      </section></main>`;
    document.getElementById('auth-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const fields = Object.fromEntries(new FormData(event.currentTarget).entries());
      const msg = document.getElementById('auth-message');
      msg.textContent = '';
      try {
        if (setup) {
          await api('/api/auth/setup', json('POST', { username: fields.username, password: fields.password }));
          const user = await api('/api/auth/me');
          state.user = user.user;
          await enterApp();
        } else if (password) {
          await api('/api/auth/change-password', json('POST', {
            currentPassword: fields.currentPassword, newPassword: fields.newPassword
          }));
          const user = await api('/api/auth/me');
          state.user = user.user;
          await enterApp();
        } else {
          const result = await api('/api/auth/login', json('POST', { username: fields.username, password: fields.password }));
          state.user = result.user;
          if (state.user.must_change_pw) renderAuth('password');
          else await enterApp();
        }
      } catch (error) {
        if (error.retryAfter) {
          const retryAt = Date.now() + error.retryAfter * 1000;
          const update = () => {
            const remaining = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
            msg.textContent = remaining ? `Too many attempts. Try again in ${remaining} s.` : '';
            if (!remaining) window.clearInterval(state.retryTimer);
          };
          window.clearInterval(state.retryTimer);
          update();
          state.retryTimer = window.setInterval(update, 1000);
        } else {
          msg.textContent = error.message;
        }
      }
    });
  }
  async function enterApp() {
    state.route = 'find';
    location.hash = '#find';
    await refreshPage();
  }
  function renderShell() {
    const isAdmin = state.user.role === 'admin';
    const nav = ['find', ...(state.user.role === 'viewer' ? [] : ['manage']), 'history', ...(isAdmin ? ['crew'] : [])];
    const initials = state.user.username.split(/[._-]/).filter(Boolean).map((part) => part[0]).join('').slice(0, 2).toUpperCase();
    const titles = { find: 'Find', manage: 'Manage', history: 'History', crew: 'Crew' };
    updateTitle(titles[state.route] || 'Find');
    if (state.theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = state.theme;
    app.innerHTML = `
      <div class="app-shell">
        <header class="top-bar">
          <a class="brand-name" href="#find">Stock Locator</a>
          <nav class="nav" aria-label="Main navigation">
            ${nav.map((item) => `<button type="button" class="${state.route === item ? 'active' : ''}" data-route="${item}">${item[0].toUpperCase() + item.slice(1)}</button>`).join('')}
          </nav>
          <div class="top-actions">
            <button class="text-button" type="button" data-action="shortcuts" aria-label="Keyboard shortcuts">Shortcuts <kbd>?</kbd></button>
            <button class="text-button theme-toggle" type="button" data-action="theme-toggle" aria-label="Switch to ${state.theme === 'dark' ? 'light' : 'dark'} theme">${state.theme === 'dark' ? 'Light' : 'Dark'}</button>
            <span class="user-identity"><strong>${escapeHtml(state.user.username)}</strong> <span>${escapeHtml(state.user.role)}</span></span>
            <button class="text-button" type="button" data-action="logout">Sign out</button>
          </div>
        </header>
        <div id="toast" class="status-line ${state.statusType}" role="status" aria-live="polite"></div>
        <main class="main" id="page-main">${renderPage()}</main>
        ${renderDialogs()}
      </div>`;
    const status = document.getElementById('toast');
    status.textContent = state.statusMessage;
    const dialog = document.getElementById('app-dialog');
    if (dialog && !dialog.open) {
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeDialogs();
      });
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) closeDialogs();
      });
      dialog.showModal();
    }
    if (state.printBox) window.setTimeout(() => window.print(), 0);
  }
  function renderPage() {
    if (state.route === 'manage') return `<div class="standard-page">${renderManage()}</div>`;
    if (state.route === 'history') return `<div class="standard-page">${renderHistory()}</div>`;
    if (state.route === 'crew') return `<div class="standard-page">${renderCrew()}</div>`;
    return renderFind();
  }

  function renderFind() {
    const floors = allFloors();
    if (!state.query?.trim()) state.results = allStockResults(floors);
    const availableFloors = floors.filter((floor) => !state.buildingFilter || String(floor.building_id) === String(state.buildingFilter));
    const focusedFloor = availableFloors.find((floor) => floor.id === state.focusFloorId) || floors.find((floor) => floor.id === state.focusFloorId) || availableFloors[0] || floors[0];
    const rackSelected = focusedFloor && allRacks(focusedFloor).find((rack) => rack.id === state.selectedRackId);
    const shownResults = state.results.filter((result) =>
      (!state.buildingFilter || result.locations.some((location) => String(location.building_id) === String(state.buildingFilter))) &&
      (!state.floorFilter || result.locations.some((location) => String(location.floor_id) === String(state.floorFilter))) &&
      (!state.colorFilter || result.color.toLowerCase() === state.colorFilter.toLowerCase())
    );
    const emptySlots = state.stockFilter === 'empty' ? collectEmptySlots(availableFloors, state.query)
      .filter((slot) => !state.floorFilter || String(slot.floor.id) === String(state.floorFilter)) : [];
    const displayResults = state.stockFilter === 'empty' ? [] : shownResults.filter((result) =>
      state.stockFilter === 'in-stock' ? result.quantity >= 10 :
        state.stockFilter === 'low' ? result.quantity > 0 && result.quantity < 10 : true
    );
    const colors = [...new Set(floors.flatMap((floor) => floor.racks.flatMap((rack) => rack.boxes.map((box) => box.color).filter(Boolean))))].sort();
    const hasInput = Boolean(state.query && state.query.trim());
    const hasSearched = Boolean(state.query && state.query.trim().length >= 2);
    return `
      <div class="workspace-grid">
        <section class="middle-column" aria-label="Find stock and results">
          <div class="middle-inner">
            <div class="page-heading"><h1>Find stock</h1>${canWrite() ? '<button class="button primary" type="button" data-action="quick-add-box">Add box</button>' : ''}</div>
            <div class="search-wrap">
              <label class="sr-only" for="part-search">Search part name, size, color, or box code</label>
              <input id="part-search" class="search-input" type="search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="search-suggestions" placeholder="Part, size, colour or box code" value="${escapeHtml(state.query || '')}" autofocus>
              <div class="suggestions" id="search-suggestions" role="listbox"></div>
            </div>
            <div class="filters" aria-label="Stock filters">
              <label class="field"><span>Building</span><select aria-label="Building filter" data-filter="building"><option value="">All buildings</option>${state.layout.buildings.map((building) => `<option value="${building.id}" ${String(building.id) === String(state.buildingFilter) ? 'selected' : ''}>${escapeHtml(building.code)}</option>`).join('')}</select></label>
              <label class="field"><span>Floor</span><select aria-label="Floor filter" data-filter="floor"><option value="">All floors</option>${availableFloors.map((floor) => `<option value="${floor.id}" ${String(floor.id) === String(state.floorFilter) ? 'selected' : ''}>${escapeHtml(floor.code)}</option>`).join('')}</select></label>
              <label class="field"><span>Colour</span><select aria-label="Colour filter" data-filter="color"><option value="">All colours</option>${colors.map((color) => `<option value="${escapeHtml(color)}" ${color === state.colorFilter ? 'selected' : ''}>${escapeHtml(color)}</option>`).join('')}</select></label>
              <label class="field"><span>Stock</span><select aria-label="Stock filter" data-filter="stock">
                ${[['all', 'All'], ['in-stock', 'In stock'], ['low', 'Low'], ['empty', 'Empty']].map(([value, label]) => `<option value="${value}" ${state.stockFilter === value ? 'selected' : ''}>${label}</option>`).join('')}
              </select></label>
            </div>
            <div class="results-heading"><h2>Parts</h2><span>${state.stockFilter === 'empty' ? emptySlots.length : displayResults.length}</span></div>
            <div class="table-scroll">
              <table class="data-table result-table">
                <thead><tr><th scope="col">Part</th><th scope="col">Size</th><th scope="col">Colour</th><th scope="col" class="numeric">Qty</th><th scope="col">Locations</th></tr></thead>
                <tbody>${state.stockFilter === 'empty'
                  ? emptySlots.map(renderEmptySlotCard).join('') || '<tr><td class="empty-row" colspan="5">No empty slots on this floor.</td></tr>'
                  : displayResults.map(renderResult).join('') || `<tr><td class="empty-row" colspan="5">${hasSearched ? `No parts match "${escapeHtml(state.query)}".` : hasInput ? 'Enter at least 2 characters to search.' : 'No parts match these filters.'}</td></tr>`}
                </tbody>
              </table>
            </div>
          </div>
        </section>
        ${renderDetailColumn(focusedFloor, rackSelected)}
      </div>`;
  }
  function renderResult(result) {
    const selected = state.selectedResult === result.result_number ? 'selected' : '';
    const locations = result.locations.map((location) =>
      `<button class="location-link" type="button" data-action="locate-box" data-box="${location.box_id}" data-floor="${location.floor_id}" data-rack="${location.rack_id}" data-level="${location.level_id}" data-column="${location.column_id}">${escapeHtml(location.location_code)}</button>`
    ).join(' · ');
    return `<tr class="result-row ${selected}" data-result="${result.result_number}" tabindex="0">
      <td><span>${escapeHtml(result.item_name)}</span><small class="result-meta">${escapeHtml([result.size, result.color].filter(Boolean).join(' · ') || 'No size or color')}</small></td><td aria-label="${escapeHtml([result.size, result.color].filter(Boolean).join(' · ') || 'No size or color specified')}">${escapeHtml(result.size)}</td>
      <td>${escapeHtml(result.color)}</td>
      <td class="numeric mono">${escapeHtml(result.quantity)}</td><td>${locations || escapeHtml(result.locations[0]?.location_code || '')}</td>
    </tr>`;
  }

  function renderEmptySlotCard(slot) {
    return `<tr class="result-row" data-action="locate-empty" data-floor="${slot.floor.id}" data-rack="${slot.rack.id}" data-level="${slot.level.id}" data-column="${slot.column.id}" tabindex="0">
      <td>Empty slot</td><td></td><td></td><td class="numeric mono">—</td><td>${escapeHtml(slot.floor.building.code)} · ${escapeHtml(slot.floor.code)} · ${escapeHtml(slot.rack.code)}-C${slot.column.idx}-${levelLetter(slot.level.idx)}</td></tr>`;
  }

  function collectEmptySlots(floors, query) {
    const normalized = String(query || '').trim().toLowerCase();
    return floors.flatMap((floor) => floor.racks.flatMap((rack) => {
      const occupied = new Set(rack.boxes.map((box) => `${box.level_id}-${box.column_id}`));
      return rack.levels.flatMap((level) => rack.columns.filter((column) =>
        !occupied.has(`${level.id}-${column.id}`) &&
        (!normalized || `${floor.building.code} ${floor.code} ${rack.code} c${column.idx} ${levelLetter(level.idx)}`.toLowerCase().includes(normalized))
      ).map((column) => ({ floor, rack, level, column })));
    }));
  }

  function renderDetailColumn(floor, rack) {
    if (!rack) return `<section class="detail-column" aria-label="Location details"><p class="empty-note">Select a part or a slot.</p></section>`;
    const slot = getSelectedSlot(rack);
    const box = slot?.box;
    const locationCode = slot ? formatLocationText(floor, rack, slot.level, slot.column) : `${floor.building.code} · ${floor.code} · ${rack.code}`;
    const status = box ? box.quantity > 0 && box.quantity < 10 ? `Low stock (${box.quantity})` : 'In stock' : slot ? 'Empty' : '';
    const capacity = getCapacity(rack);
    const tab = state.detailTab === 'timeline' ? 'history' : state.detailTab || 'location';
    return `<section class="detail-column ${rack ? 'detail-open' : ''}" aria-label="Location details">
      <header class="detail-header">
        <button type="button" class="mobile-back text-button" data-action="detail-back">← Results</button>
        <div class="detail-heading"><h2 class="location">${escapeHtml(locationCode)}</h2>${status ? `<p class="status-text ${box ? box.quantity > 0 && box.quantity < 10 ? 'low' : 'in-stock' : ''}">${escapeHtml(status)}</p>` : ''}</div>
      </header>
      <nav class="detail-tabs" aria-label="Location detail tabs">
        ${['location', 'box', 'history'].map((name) => `<button class="${tab === name ? 'active' : ''}" data-action="detail-tab" data-tab="${name}">${name === 'box' ? 'Box' : name[0].toUpperCase() + name.slice(1)}</button>`).join('')}
      </nav>
      <div class="detail-content">
        ${tab === 'location' ? renderLocationTab(floor, rack, slot, capacity) : ''}
        ${tab === 'box' ? renderBoxTab(rack, slot) : ''}
        ${tab === 'history' ? slot ? `<section class="detail-section"><h3>Slot history</h3>${state.timeline.length ? renderTimeline(state.timeline) : '<div class="empty-note">No recorded changes.</div>'}</section>` : '<p class="empty-note">Select a slot first.</p>' : ''}
      </div>
    </section>`;
  }

  function getSelectedSlot(rack) {
    if (!rack || !state.selectedSlot || state.selectedSlot.rackId !== rack.id) return null;
    const level = rack.levels.find((entry) => entry.id === state.selectedSlot.levelId);
    const column = rack.columns.find((entry) => entry.id === state.selectedSlot.columnId);
    if (!level || !column) return null;
    const box = rack.boxes.find((entry) => entry.level_id === level.id && entry.column_id === column.id);
    return { level, column, box };
  }

  function getCapacity(rack) {
    const total = rack.levels.length * rack.columns.length;
    const used = rack.boxes.length;
    return { used, total, percent: total ? Math.round((used / total) * 100) : 0 };
  }

  function formatLocationText(floor, rack, level, column) {
    return `${floor.building?.code || floor.building_code} · ${floor.code} · ${rack.code}-C${column.idx}-${levelLetter(level.idx)}`;
  }

  function renderLocationTab(floor, rack, slot, capacity) {
    if (!floor) return `<div class="empty-state">No buildings yet. Add a building in Manage to begin.</div>`;
    if (!rack) return `<section class="detail-section floor-overview">
      <div class="section-title"><h3>${escapeHtml(floor.building.code)} · ${escapeHtml(floor.code)}</h3></div>
      ${renderFloorPlan(floor)}
      <div class="floor-strip">${allFloors().map((entry) => `<button class="floor-button ${entry.id === floor.id ? 'active' : ''}" data-action="focus-floor" data-floor="${entry.id}">${escapeHtml(entry.building.code)} · ${escapeHtml(entry.code)}</button>`).join('')}</div>
    </section>`;
    return `<section class="detail-section">
      <p class="rack-capacity">${capacity.used} of ${capacity.total} slots used</p>
      <div class="rack-toolbar"><button class="button secondary" data-action="clear-rack">Floor plan</button></div>
      ${renderRack(rack, floor, false)}
    </section>
    ${slot?.box ? renderOtherLocations(slot.box, rack) : ''}`;
  }

  function renderBoxTab(rack, slot) {
    if (!slot) return '<p class="empty-note">Select a slot first.</p>';
    if (!slot.box) return `<section class="detail-section box-detail-section"><p class="empty-note">Empty slot.</p>${canWrite() ? '<button class="button primary" data-action="add-location">Add box</button>' : ''}</section>`;
    const box = slot.box;
    return `<section class="detail-section box-detail-section">
      <table class="detail-table"><tbody>
        <tr><th scope="row">Box code</th><td class="location">${escapeHtml(box.box_code)}</td></tr>
        <tr><th scope="row">Part</th><td>${escapeHtml(box.item_name)}</td></tr>
        <tr><th scope="row">Size</th><td>${escapeHtml(box.size || '—')}</td></tr>
        <tr><th scope="row">Colour</th><td>${escapeHtml(box.color || '—')}</td></tr>
        <tr><th scope="row">Quantity</th><td class="quantity">${escapeHtml(box.quantity)}</td></tr>
        <tr><th scope="row">Updated by</th><td>${escapeHtml(box.updated_by || 'system')}</td></tr>
        <tr><th scope="row">Updated at</th><td class="timestamp">${escapeHtml(formatDateTime(box.updated_at))}</td></tr>
      </tbody></table>
      ${canWrite() ? `<div class="box-actions"><button class="button secondary" data-action="edit-box" data-box="${box.id}">Edit</button><button class="button secondary" data-action="move-box" data-box="${box.id}">Move</button><button class="button secondary" data-action="print-label" data-box="${box.id}">Print label</button></div>` : ''}
    </section>`;
  }

  function renderOtherLocations(box) {
    const matches = state.results.find((result) =>
      result.item_name.toLowerCase() === box.item_name.toLowerCase() &&
      result.size.toLowerCase() === box.size.toLowerCase() &&
      result.color.toLowerCase() === box.color.toLowerCase()
    );
    const locations = (matches?.locations || []).filter((entry) => entry.box_id !== box.id);
    return `<section class="detail-section other-locations">
      <h3>Other locations of this part</h3>
      <div class="table-scroll"><table class="data-table"><thead><tr><th scope="col">Location</th><th scope="col">Box</th><th scope="col" class="numeric">Qty</th></tr></thead><tbody>
      ${locations.map((entry) => `<tr><td><button class="location-link" data-action="locate-box" data-box="${entry.box_id}" data-floor="${entry.floor_id}" data-rack="${entry.rack_id}" data-level="${entry.level_id}" data-column="${entry.column_id}">${escapeHtml(entry.location_code)}</button></td><td>${escapeHtml(entry.box_code || '')}</td><td class="numeric mono">${escapeHtml(entry.quantity)}</td></tr>`).join('')}
      </tbody></table></div>
      ${canWrite() ? '<button class="text-button" type="button" data-action="add-location">Add another location</button>' : ''}
    </section>`;
  }

  function renderFloorPlan(floor) {
    const racks = allRacks(floor);
    const total = (rack) => rack.levels.length * rack.columns.length;
    return `<div class="table-scroll"><table class="data-table"><caption>${escapeHtml(floor.name)} racks</caption>
      <thead><tr><th scope="col">Rack</th><th scope="col" class="numeric">Levels</th><th scope="col" class="numeric">Columns</th><th scope="col">Used / Total</th></tr></thead>
      <tbody>${racks.map((rack) => `<tr><td><button class="text-button location" data-action="rack-select" data-rack="${rack.id}" data-floor="${floor.id}">${escapeHtml(rack.code)}</button></td><td class="numeric">${rack.levels.length}</td><td class="numeric">${rack.columns.length}</td><td>${rack.boxes.length} / ${total(rack)}</td></tr>`).join('') || '<tr><td class="empty-row" colspan="4">No racks on this floor.</td></tr>'}</tbody>
    </table></div>`;
  }
  function renderRack(rack, floor, historical, changedIds = []) {
    const levels = [...(rack.levels || [])].sort((a, b) => a.idx - b.idx);
    const columns = [...(rack.columns || [])].sort((a, b) => a.idx - b.idx);
    const boxIndex = new Map((rack.boxes || []).map((box) => [`${box.level_id}-${box.column_id}`, box]));
    const matches = new Set(state.results.flatMap((result) => result.locations.map((location) => location.box_id)));
    const showRemovalControls = state.route === 'manage' && state.manageSelection?.kind === 'rack';
    return `<div class="rack-grid-wrap"><table class="rack-grid" style="min-width: ${56 + columns.length * 96}px" aria-label="Rack ${escapeHtml(rack.code)} shelving">
      <thead><tr><th scope="col">Level</th>${columns.map((column) => {
        const boxCount = (rack.boxes || []).filter((box) => box.column_id === column.id).length;
        return `<th scope="col" class="numeric">${column.idx}${showRemovalControls ? `<button class="header-remove" type="button" data-action="delete-layout" data-kind="columns" data-id="${column.id}" ${boxCount ? 'disabled' : ''} title="${boxCount ? `Remove the ${boxCount} boxes first` : `Remove column ${column.idx}`}">Remove</button>` : ''}</th>`;
      }).join('')}</tr></thead>
      <tbody>${levels.slice().reverse().map((level) => {
        const boxCount = (rack.boxes || []).filter((box) => box.level_id === level.id).length;
        return `<tr><th scope="row">${escapeHtml(levelLetter(level.idx))}${showRemovalControls ? `<button class="header-remove" type="button" data-action="delete-layout" data-kind="levels" data-id="${level.id}" ${boxCount ? 'disabled' : ''} title="${boxCount ? `Remove the ${boxCount} boxes first` : `Remove level ${levelLetter(level.idx)}`}">Remove</button>` : ''}</th>${columns.map((column) => {
        const box = boxIndex.get(`${level.id}-${column.id}`);
        const matched = box && matches.has(box.id);
        const changed = changedIds.includes(`${level.id}-${column.id}`);
        const selected = state.selectedSlot?.levelId === level.id && state.selectedSlot?.columnId === column.id;
        const itemLabel = box ? box.item_name : '';
        return `<td class="${box && box.quantity > 0 && box.quantity < 10 ? 'low-stock-cell' : ''} ${selected ? 'selected-cell' : ''}">
          <button type="button" class="rack-cell ${matched ? 'matched' : ''} ${historical ? 'historical-cell' : ''}" data-action="${historical ? 'history-slot-select' : 'slot-select'}" data-level="${level.id}" data-column="${column.id}" data-rack="${rack.id}" aria-label="${box ? `${escapeHtml(box.item_name)} quantity ${box.quantity}` : 'Empty slot'} column ${column.idx}, level ${escapeHtml(levelLetter(level.idx))}" title="${escapeHtml(box ? `${box.item_name} · ${box.quantity} · ${box.box_code}` : 'Empty slot')} · ${escapeHtml(floor.code)} · ${escapeHtml(rack.code)}-C${column.idx}-${levelLetter(level.idx)}">
            ${changed ? '<span class="changed-mark" aria-label="Changed">●</span>' : ''}
            ${box ? `<span class="slot-box-code">${escapeHtml(box.box_code)}</span><span class="slot-name">${escapeHtml(itemLabel)}</span><span class="slot-qty">${escapeHtml(box.quantity)}${box.quantity > 0 && box.quantity < 10 ? '<span class="slot-stock-label">Low</span>' : ''}</span>` : '<span class="slot-empty">Empty</span>'}
          </button>
        </td>`;
      }).join('')}</tr>`;
      }).join('') || `<tr><td class="empty-row" colspan="${columns.length + 1}">No levels</td></tr>`}</tbody>
    </table></div>`;
  }
  function levelLetter(index) {
    let current = Number(index);
    let label = '';
    while (current > 0) { current -= 1; label = String.fromCharCode(65 + current % 26) + label; current = Math.floor(current / 26); }
    return label || 'A';
  }
  function shortLabel(value) {
    const text = String(value || '');
    return text.length > 7 ? `${text.slice(0, 6)}…` : text;
  }

  function renderRackDetails(rack) {
    const levels = [...(rack.levels || [])].sort((a, b) => a.idx - b.idx);
    const columns = [...(rack.columns || [])].sort((a, b) => a.idx - b.idx);
    const boxIndex = new Map((rack.boxes || []).map((box) => [`${box.level_id}-${box.column_id}`, box]));
    const slotMarkup = levels.slice().reverse().flatMap((level) => columns.map((column) => {
      const box = boxIndex.get(`${level.id}-${column.id}`);
      return `<tr><td class="mono">C${column.idx} · ${levelLetter(level.idx)}</td><td>${box ? escapeHtml(shortLabel(box.item_name)) : 'Empty'}</td><td class="numeric mono">${box ? box.quantity : ''}</td></tr>`;
    })).join('');
    return `<h3>${escapeHtml(rack.code)} · slots</h3><div class="table-scroll"><table class="data-table"><thead><tr><th scope="col">Location</th><th scope="col">Part</th><th scope="col" class="numeric">Qty</th></tr></thead><tbody>${slotMarkup || '<tr><td class="empty-row" colspan="3">Add a level and column in Manage.</td></tr>'}</tbody></table></div>`;
  }
  function renderSlotDetails(rack) {
    if (!state.selectedSlot || state.selectedSlot.rackId !== rack.id) return '<p class="subheading">Select a slot to view its stock and history.</p>';
    const level = rack.levels.find((entry) => entry.id === state.selectedSlot.levelId);
    const column = rack.columns.find((entry) => entry.id === state.selectedSlot.columnId);
    const box = rack.boxes.find((entry) => entry.level_id === level?.id && entry.column_id === column?.id);
    const location = `${rack.code}-C${column?.idx}-${levelLetter(level?.idx)}`;
    if (!box) return `<p class="location">${escapeHtml(location)}</p><p class="status-text">Empty slot</p>`;
    const previous = state.timeline.find((event) => event.before?.item_name);
    return `<table class="detail-table">
      <tbody><tr><th scope="row">Location</th><td class="location">${escapeHtml(location)} · ${escapeHtml(box.box_code)}</td></tr>
      <tr><th scope="row">Part</th><td>${escapeHtml(box.item_name)}</td></tr>
      <tr><th scope="row">Size / colour</th><td>${escapeHtml([box.size, box.color].filter(Boolean).join(' · ') || 'No size or color')}</td></tr>
      <tr><th scope="row">Quantity</th><td class="quantity">${escapeHtml(box.quantity)}</td></tr>
      <tr><th scope="row">Updated</th><td class="timestamp">${escapeHtml(formatDateTime(box.updated_at))}</td></tr>
      ${previous ? `<tr><th scope="row">Previous</th><td>${escapeHtml(previous.before.item_name)} · ${escapeHtml(previous.before.quantity)}</td></tr>` : ''}</tbody></table>
      <button class="button secondary" data-action="load-timeline" data-level="${level.id}" data-column="${column.id}">History</button>`;
  }
  function canWrite() { return ['admin', 'manager'].includes(state.user?.role); }
  function renderTimeline(events) {
    if (!events.length) return '<p class="empty-note">No recorded changes.</p>';
    return `<div class="table-scroll"><table class="data-table"><thead><tr><th scope="col">Time</th><th scope="col">User</th><th scope="col">Action</th><th scope="col">Change</th></tr></thead>
      <tbody>${events.map((event) => `<tr><td class="timestamp">${escapeHtml(formatDateTime(event.at))}</td>
      <td>${escapeHtml(event.username || 'system')}</td><td>${escapeHtml(event.action)}</td><td>${escapeHtml(eventSummary(event))}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function eventSummary(event) {
    const after = event.after || {};
    const before = event.before || {};
    const describe = (snapshot) => snapshot.item_name
      ? `${snapshot.box_code || ''} · ${snapshot.item_name} · ${[snapshot.size, snapshot.color].filter(Boolean).join(' · ')} · qty ${snapshot.quantity}${snapshot.location_code || event.location_code ? ` · ${snapshot.location_code || event.location_code}` : ''}`
      : 'empty';
    return `Before: ${describe(before)}\nAfter: ${describe(after)}`;
  }

  function renderManage() {
    const selected = getManageSelection();
    return `<div class="page-heading"><h1>Warehouse layout</h1></div>
      <div class="manage-layout">
        <aside class="manage-tree ${state.layout.buildings.length ? '' : 'manage-tree-empty'}" aria-label="Warehouse locations">
          <div class="tree-heading"><h2>Locations</h2>${canWrite() ? '<button class="text-button" type="button" data-action="new-building">Add building</button>' : ''}</div>
          ${state.layout.buildings.map((building) => renderBuilding(building, selected)).join('') || '<p class="empty-note">No buildings yet.</p>'}
          ${canWrite() && (state.newBuildingOpen || !state.layout.buildings.length) ? `<form class="form-grid" data-form="add-building">
            <label><span>Name <span class="required">*</span></span><input name="name" required maxlength="60"></label>
            <label><span>Building code (e.g. B1) <span class="required">*</span></span><input name="code" required maxlength="12"></label>
            <div class="form-actions"><button class="button primary">Add building</button><button class="text-button" type="button" data-action="close-building-form">Cancel</button></div></form>` : ''}
        </aside>
        <section class="manage-details">${renderManageDetails(selected)}</section>
      </div>`;
  }
  function getManageSelection() {
    const buildings = state.layout.buildings;
    const selection = state.manageSelection;
    if (selection?.kind === 'building' && buildings.some((building) => building.id === selection.id)) return selection;
    if (selection?.kind === 'floor' && allFloors().some((floor) => floor.id === selection.id)) return selection;
    if (selection?.kind === 'rack' && allFloors().some((floor) => floor.racks.some((rack) => rack.id === selection.id))) return selection;
    const first = buildings[0];
    if (!first) return null;
    state.manageSelection = { kind: 'building', id: first.id };
    state.manageExpanded.add(`building-${first.id}`);
    return state.manageSelection;
  }
  function renderBuilding(building, selected) {
    const isSelected = selected?.kind === 'building' && selected.id === building.id;
    const expanded = state.manageExpanded.has(`building-${building.id}`);
    return `<div class="tree-node">
      <div class="tree-row ${isSelected ? 'selected' : ''}">
        <button type="button" class="tree-toggle" data-action="tree-toggle" data-key="building-${building.id}" aria-expanded="${expanded}">${expanded ? '▾' : '▸'}</button>
        <button type="button" class="tree-select" data-action="manage-select" data-kind="building" data-id="${building.id}" data-name="${escapeHtml(building.name)}" data-code="${escapeHtml(building.code)}">${escapeHtml(building.name)} <span class="location">${escapeHtml(building.code)}</span></button>
      </div>
      ${expanded ? `<div class="tree-children">${(building.floors || []).map((floor) => renderFloor(floor, building.id, selected)).join('')}</div>` : ''}
    </div>`;
  }
  function renderFloor(floor, buildingId, selected) {
    const isSelected = selected?.kind === 'floor' && selected.id === floor.id;
    const expanded = state.manageExpanded.has(`floor-${floor.id}`);
    return `<div class="tree-node">
      <div class="tree-row nested ${isSelected ? 'selected' : ''}">
        <button type="button" class="tree-toggle" data-action="tree-toggle" data-key="floor-${floor.id}" aria-expanded="${expanded}">${expanded ? '▾' : '▸'}</button>
        <button type="button" class="tree-select" data-action="manage-select" data-kind="floor" data-id="${floor.id}" data-building="${buildingId}" data-name="${escapeHtml(floor.name)}" data-code="${escapeHtml(floor.code)}">${escapeHtml(floor.name)} <span class="location">${escapeHtml(floor.code)}</span></button>
      </div>
      ${expanded ? `<div class="tree-children">${(floor.racks || []).map((rack) => `<button type="button" class="tree-select nested ${selected?.kind === 'rack' && selected.id === rack.id ? 'selected' : ''}" data-action="manage-select" data-kind="rack" data-id="${rack.id}" data-floor="${floor.id}">${escapeHtml(rack.code)}</button>`).join('')}</div>` : ''}
    </div>`;
  }
  function renderManageDetails(selection) {
    if (!selection) return canWrite() ? '<p class="empty-note">No buildings yet.</p>' : '<p class="empty-note">No warehouse locations.</p>';
    const building = selection.kind === 'building'
      ? state.layout.buildings.find((entry) => entry.id === selection.id)
      : state.layout.buildings.find((entry) => entry.floors.some((entryFloor) =>
        selection.kind === 'floor'
          ? entryFloor.id === selection.id
          : entryFloor.racks.some((entryRack) => entryRack.id === selection.id)));
    if (!building) return '<p class="empty-note">Location not found.</p>';
    const floor = selection.kind === 'floor' ? building.floors.find((entry) => entry.id === selection.id) :
      selection.kind === 'rack' ? building.floors.find((entry) => entry.racks.some((rack) => rack.id === selection.id)) : null;
    const rack = floor?.racks.find((entry) => entry.id === selection.id);
    if (selection.kind === 'rack' && rack) {
      return `<div class="detail-heading"><h2>Rack ${escapeHtml(rack.code)}</h2><div class="detail-header-actions">
        <button class="button secondary" data-action="add-level" data-rack="${rack.id}">Add level</button>
        <button class="button secondary" data-action="add-column" data-rack="${rack.id}">Add column</button>
        <button class="text-button danger" data-action="delete-layout" data-kind="racks" data-id="${rack.id}">Delete rack</button></div></div>
        <form class="form-row" data-form="update-rack" data-id="${rack.id}">
          <label><span>Rack code <span class="required">*</span></span><input name="code" value="${escapeHtml(rack.code)}" maxlength="12" required></label>
          <button class="button primary">Save</button></form>
        ${renderRack(rack, floor, false)}`;
    }
    const selectedFloor = selection.kind === 'floor' ? floor : null;
    const entity = selectedFloor || building;
    const kind = selectedFloor ? 'floors' : 'buildings';
    const children = selectedFloor ? selectedFloor.racks : building.floors;
    const childRows = children.map((child) => `<tr><td>${escapeHtml(selectedFloor ? child.code : child.name)}</td>
      <td>${selectedFloor ? `${child.levels.length} levels · ${child.columns.length} columns` : child.racks.length + ' racks'}</td>
      <td><button class="text-button" data-action="manage-select" data-kind="${selectedFloor ? 'rack' : 'floor'}" data-id="${child.id}" ${selectedFloor ? `data-floor="${selectedFloor.id}"` : `data-building="${building.id}"`}>Open</button>
      <button class="text-button danger" data-action="delete-layout" data-kind="${selectedFloor ? 'racks' : 'floors'}" data-id="${child.id}">Delete</button></td></tr>`).join('');
    return `<div class="detail-heading"><h2>${selectedFloor ? 'Floor' : 'Building'}: ${escapeHtml(entity.name)}</h2>
      <button class="text-button danger" data-action="delete-layout" data-kind="${kind}" data-id="${entity.id}">Delete ${selectedFloor ? 'floor' : 'building'}</button></div>
      <form class="form-row" data-form="update-location" data-kind="${kind}" data-id="${entity.id}">
        <label><span>Name <span class="required">*</span></span><input name="name" value="${escapeHtml(entity.name)}" maxlength="60" required></label>
        <label><span>Code <span class="required">*</span></span><input name="code" value="${escapeHtml(entity.code)}" maxlength="12" required></label>
        <button class="button primary">Save</button></form>
      <div class="section-title"><h3>${selectedFloor ? 'Racks' : 'Floors'}</h3></div>
      <div class="table-scroll"><table class="data-table"><thead><tr><th scope="col">${selectedFloor ? 'Rack' : 'Floor'}</th><th scope="col">Layout</th><th scope="col">Actions</th></tr></thead>
      <tbody>${childRows || `<tr><td class="empty-row" colspan="3">No ${selectedFloor ? 'racks' : 'floors'} yet.</td></tr>`}</tbody></table></div>
      ${canWrite() ? selectedFloor
        ? `<form class="form-row" data-form="add-rack" data-floor="${selectedFloor.id}"><label><span>Rack code (e.g. R1) <span class="required">*</span></span><input name="code" maxlength="12" required></label><button class="button primary">Add rack</button></form>`
        : `<form class="form-row" data-form="add-floor" data-building="${building.id}"><label><span>Floor name <span class="required">*</span></span><input name="name" maxlength="60" required></label><label><span>Floor code (e.g. F1) <span class="required">*</span></span><input name="code" maxlength="12" required></label><button class="button primary">Add floor</button></form>`
        : ''}`;
  }

  function renderHistory() {
    const floors = allFloors();
    return `<div class="page-heading"><h1>Stock history</h1></div>
      <form class="history-controls" id="history-form">
        <label class="field"><span>Floor</span><select id="history-floor" name="floor_id">${floors.map((floor) => `<option value="${floor.id}" ${String(floor.id) === String(state.historyFloorId) ? 'selected' : ''}>${escapeHtml(floor.building.code)} · ${escapeHtml(floor.code)} · ${escapeHtml(floor.name)}</option>`).join('')}</select></label>
        <label class="field"><span>As of <span class="required">*</span></span><input id="history-at" name="at" type="text" inputmode="numeric" placeholder="11 Dec 2026, 11:58" value="${escapeHtml(formatDateTime(state.historyAt || localDateTime()))}" required></label>
        <button class="button primary">Show</button>
        <div class="history-presets"><button type="button" class="text-button" data-action="history-preset" data-preset="now">Now</button>
          <button type="button" class="text-button" data-action="history-preset" data-preset="hour">1 h ago</button>
          <button type="button" class="text-button" data-action="history-preset" data-preset="today">Start of today</button>
          <button type="button" class="text-button" data-action="history-preset" data-preset="yesterday">Yesterday 18:00</button></div>
      </form>
      ${state.historyLayout ? `<div class="history-note">Showing ${escapeHtml(state.historyLayout.floor?.building_code || '')} · ${escapeHtml(state.historyLayout.floor?.code || '')} as it was on ${escapeHtml(formatDateTime(toIsoInstant(state.historyAt)))} (${escapeHtml(Intl.DateTimeFormat().resolvedOptions().timeZone)}).</div>
        ${renderHistoryMap(state.historyLayout)}` : '<p class="empty-note">Choose a floor and date to view its stock history.</p>'}`;
  }
  function renderHistoryMap(history) {
    const floor = history.floor;
    if (!floor) return '<p class="empty-note">No history for this date.</p>';
    return `<section class="history-layout"><h2>${escapeHtml(floor.building_code)} · ${escapeHtml(floor.code)} · ${escapeHtml(floor.name)}</h2>
      ${floor.racks.map((rack) => `<section class="history-rack"><h3>${escapeHtml(rack.code)}</h3>${renderRack(rack, floor, true, history.changedSlots)}</section>`).join('') || '<p class="empty-note">No racks were recorded on this floor.</p>'}
      <section class="detail-section"><h3>Changed slots</h3>${renderHistoryChanges(history)}</section>
      ${state.historyTimeline.length ? `<section class="detail-section"><h3>Selected slot history</h3>${renderTimeline(state.historyTimeline)}</section>` : ''}</section>`;
  }
  function renderHistoryChanges(history) {
    const changed = new Set(history.changedSlots || []);
    const slots = (history.floor?.racks || []).flatMap((rack) => rack.levels.flatMap((level) =>
      rack.columns.filter((column) => changed.has(`${level.id}-${column.id}`)).map((column) => ({
        rack, level, column,
        box: rack.boxes.find((entry) => entry.level_id === level.id && entry.column_id === column.id)
      }))));
    if (!slots.length) return '<p class="empty-note">No slots changed on this day.</p>';
    return `<p class="subheading">Select a slot to review its audit timeline.</p><div class="table-scroll"><table class="data-table">
      <thead><tr><th scope="col">Location</th><th scope="col">Stock at selected time</th><th scope="col">History</th></tr></thead>
      <tbody>${slots.map(({ rack, level, column, box }) => `<tr>
        <td class="location">${escapeHtml(formatLocationText(history.floor, rack, level, column))}</td>
        <td>${box ? `${escapeHtml(box.box_code)} · ${escapeHtml(box.item_name)} · qty ${escapeHtml(box.quantity)}` : 'Empty slot'}</td>
        <td><button class="text-button" type="button" data-action="history-slot-select" data-level="${level.id}" data-column="${column.id}" data-rack="${rack.id}">View timeline</button></td>
      </tr>`).join('')}</tbody></table></div>`;
  }
  function localDateTime(now = new Date()) {
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  }
  function formatDateTime(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-GB', {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
    }).format(date);
  }
  function parseDateTimeDisplay(value) {
    const match = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4}), (\d{2}):(\d{2})$/.exec(String(value).trim());
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = match ? months.findIndex((name) => name.toLowerCase() === match[2].toLowerCase()) : -1;
    if (!match || month < 0) throw new Error('Enter a date as “11 Dec 2026, 11:58”.');
    const [, dayText, , yearText, hourText, minuteText] = match;
    const date = new Date(Number(yearText), month, Number(dayText), Number(hourText), Number(minuteText));
    if (date.getFullYear() !== Number(yearText) || date.getMonth() !== month ||
      date.getDate() !== Number(dayText) || date.getHours() !== Number(hourText) ||
      date.getMinutes() !== Number(minuteText)) throw new Error('Enter a valid date and time.');
    return localDateTime(date);
  }
  function toIsoInstant(localValue) {
    return new Date(localValue).toISOString();
  }
  function historyTimelineUrl(levelId, columnId, localValue = localDateTime()) {
    const params = new URLSearchParams({
      level_id: levelId,
      column_id: columnId,
      at: toIsoInstant(localValue)
    });
    return `/api/history/timeline?${params}`;
  }
  async function loadHistory() {
    const floorId = state.historyFloorId;
    if (!floorId) return;
    const selected = state.historyAt || localDateTime();
    state.historyAt = selected;
    try {
      const localDayStart = `${selected.slice(0, 10)}T00:00:00`;
      const params = new URLSearchParams({
        at: toIsoInstant(selected),
        dayStart: toIsoInstant(localDayStart)
      });
      const data = await api(`/api/history/floors/${floorId}?${params}`);
      state.historyLayout = data;
      state.historyTimeline = [];
      renderShell();
    } catch (error) {
      if (error.status !== 404) throw error;
      state.historyLayout = { floor: null, changedSlots: [] };
      state.historyTimeline = [];
      renderShell();
    }
  }

  function renderCrew() {
    return `<div class="page-heading"><div><h1>Crew</h1><p class="subheading">Manage team access to this warehouse.</p></div>
      <button class="button primary" type="button" data-action="new-user">Add member</button></div>
      <section class="content-panel"><div id="crew-table">${state.crewUsers ? renderCrewTable(state.crewUsers) : '<p class="empty-note">Loading accounts…</p>'}</div></section>`;
  }
  function renderCrewTable(users) {
    return `<div class="table-scroll"><table class="data-table crew-list"><thead><tr><th scope="col">Member</th><th scope="col">Role</th><th scope="col">Password status</th><th scope="col">Actions</th></tr></thead><tbody>
      ${users.map((user) => `<tr><td><strong>${escapeHtml(user.username)}</strong>${user.id === state.user.id ? '<small class="muted">You</small>' : ''}</td><td><select data-action="role-change" data-id="${user.id}" aria-label="Role for ${escapeHtml(user.username)}">
        ${['admin', 'manager', 'viewer'].map((role) => `<option ${user.role === role ? 'selected' : ''} value="${role}">${role}</option>`).join('')}</select></td>
        <td><span class="status-pill ${user.must_change_pw ? 'warning' : 'success'}">${user.must_change_pw ? 'Change required' : 'Active'}</span></td>
        <td><button class="text-button" data-action="reset-password" data-id="${user.id}" data-name="${escapeHtml(user.username)}">Reset password</button></td></tr>`).join('')}
      </tbody></table></div>`;
  }
  async function loadCrew() {
    try {
      const data = await api('/api/auth/crew');
      const target = document.getElementById('crew-table');
      if (!target) return;
      state.crewUsers = data.users;
      target.innerHTML = renderCrewTable(state.crewUsers);
    } catch (error) { handleError(error); }
  }

  function renderDialogs() {
    if (state.printBox) {
      const { floor, rack, box, level, column } = state.printBox;
      return `<section class="print-sheet" aria-label="Box label"><div class="print-label">
        <div class="print-brand">Stock Locator</div><strong class="print-code">${escapeHtml(box.box_code)}</strong>
        <div class="print-item">${escapeHtml(box.item_name)}</div>
        <div class="print-meta">${escapeHtml([box.size, box.color].filter(Boolean).join(' · ') || 'No size or colour')}</div>
        <div class="print-location">${escapeHtml(formatLocationText(floor, rack, level, column))}</div>
        <div class="print-quantity">Quantity: ${escapeHtml(box.quantity)}</div>
      </div></section>`;
    }
    if (!state.boxDialog && !state.passwordDialog && !state.confirmAction && !state.newUserOpen && !state.shortcutsOpen) return '';
    let content = '';
    if (state.boxDialog) content = renderBoxDialog(state.boxDialog);
    else if (state.passwordDialog) content = `<form class="dialog-card" data-form="reset-password">
      <div class="dialog-heading"><div><p class="eyebrow">Account security</p><h2>Reset password</h2></div>
        <button class="icon-button" type="button" data-action="close-dialog" aria-label="Close dialog">×</button></div>
      <p class="dialog-copy">Set a temporary password for ${escapeHtml(state.passwordDialog.username)}. They will be asked to change it when they sign in.</p>
      <label class="field"><span>Temporary password <span class="required">*</span></span><input name="password" type="password" minlength="10" autocomplete="new-password" required></label>
      <div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button primary">Reset password</button></div></form>`;
    else if (state.newUserOpen) content = `<form class="dialog-card" data-form="add-user">
      <div class="dialog-heading"><div><p class="eyebrow">Team access</p><h2>Add member</h2></div>
        <button class="icon-button" type="button" data-action="close-dialog" aria-label="Close dialog">×</button></div>
      <label class="field"><span>Username <span class="required">*</span></span><input name="username" minlength="3" maxlength="32" autocomplete="username" required></label>
      <label class="field"><span>Temporary password <span class="required">*</span></span><input name="password" type="password" minlength="10" autocomplete="new-password" required></label>
      <label class="field"><span>Role</span><select name="role"><option value="manager">Manager</option><option value="viewer">Viewer</option><option value="admin">Admin</option></select></label>
      <div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button primary">Create account</button></div></form>`;
    else if (state.confirmAction) content = `<form class="dialog-card" data-form="confirm">
      <div class="dialog-heading"><div><p class="eyebrow">Please confirm</p><h2>${escapeHtml(state.confirmAction.title)}</h2></div>
        <button class="icon-button" type="button" data-action="close-dialog" aria-label="Close dialog">×</button></div>
      <p class="dialog-copy">${escapeHtml(state.confirmAction.message)}</p>
      <div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button>
        <button class="button danger-button">Confirm</button></div></form>`;
    else content = `<section class="dialog-card shortcuts-card" aria-labelledby="shortcuts-title">
      <div class="dialog-heading"><div><p class="eyebrow">Keyboard</p><h2 id="shortcuts-title">Shortcuts</h2></div>
        <button class="icon-button" type="button" data-action="close-dialog" aria-label="Close dialog">×</button></div>
      <dl class="shortcut-list"><div><dt><kbd>/</kbd></dt><dd>Focus part search</dd></div>
        <div><dt><kbd>N</kbd></dt><dd>Add a box</dd></div><div><dt><kbd>?</kbd></dt><dd>Show shortcuts</dd></div>
        <div><dt><kbd>Esc</kbd></dt><dd>Close dialog</dd></div></dl></section>`;
    return `<dialog class="app-dialog" id="app-dialog">${content}</dialog>`;
  }
  function renderBoxDialog(dialog) {
    const { mode, box, floor, rack, level, column } = dialog;
    const isMove = mode === 'move';
    const isEdit = mode === 'edit';
    const title = isMove ? 'Move box' : isEdit ? 'Edit box' : 'Add box';
    const emptySlots = isMove ? collectEmptySlots(allFloors(), '').filter((slot) => slot.rack.id !== rack.id ||
      slot.level.id !== level.id || slot.column.id !== column.id) : [];
    return `<form class="dialog-card box-form" data-form="box">
      <div class="dialog-heading"><div><p class="eyebrow">${isMove ? 'Relocate stock' : isEdit ? 'Update stock record' : 'New stock record'}</p><h2>${title}</h2></div>
        <button class="icon-button" type="button" data-action="close-dialog" aria-label="Close dialog">×</button></div>
      ${isMove ? emptySlots.length
        ? `<label class="field"><span>Destination slot <span class="required">*</span></span><select name="slot" required>${emptySlots.map((slot) => `<option value="${slot.level.id}:${slot.column.id}">${escapeHtml(formatLocationText(slot.floor, slot.rack, slot.level, slot.column))}</option>`).join('')}</select></label>`
        : '<p class="empty-note">No empty slots are available to move this box.</p>' :
        `<p class="dialog-location">${escapeHtml(formatLocationText(floor, rack, level, column))}</p>`}
      <label class="field"><span>Part name <span class="required">*</span></span><input name="item_name" value="${escapeHtml(box?.item_name || dialog.pending?.item_name || '')}" maxlength="120" required></label>
      <div class="form-pair"><label class="field"><span>Size</span><input name="size" value="${escapeHtml(box?.size || dialog.pending?.size || '')}" maxlength="50"></label>
        <label class="field"><span>Colour</span><input name="color" value="${escapeHtml(box?.color || dialog.pending?.color || '')}" maxlength="50"></label></div>
      <div class="form-pair"><label class="field"><span>Quantity <span class="required">*</span></span><input name="quantity" type="number" min="0" step="1" value="${escapeHtml(box?.quantity ?? '')}" required></label>
        <label class="field"><span>Box code${isEdit || isMove ? ' <span class="required">*</span>' : ' (optional)'}</span><input name="box_code" value="${escapeHtml(box?.box_code || '')}" maxlength="32" ${isEdit || isMove ? 'required' : ''}></label></div>
      <div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button>
        <button class="button primary" ${isMove && !emptySlots.length ? 'disabled' : ''}>${title}</button></div></form>`;
  }
  function openBoxDialog(mode, context) {
    state.boxDialog = { mode, ...context };
    renderShell();
    document.querySelector('#app-dialog input[name="item_name"]')?.focus();
  }
  function closeDialogs() {
    state.boxDialog = null;
    state.passwordDialog = null;
    state.confirmAction = null;
    state.newUserOpen = false;
    state.shortcutsOpen = false;
    renderShell();
    if (state.route === 'crew') loadCrew();
  }
  function findBoxContext(boxId) {
    for (const floor of allFloors()) {
      for (const rack of floor.racks) {
        const box = rack.boxes.find((entry) => entry.id === Number(boxId));
        if (box) return {
          floor, rack, box,
          level: rack.levels.find((entry) => entry.id === box.level_id),
          column: rack.columns.find((entry) => entry.id === box.column_id)
        };
      }
    }
    return null;
  }
  function confirm(message, title, action) {
    state.confirmAction = { message, title, ...action };
    renderShell();
  }
  function startPrint(context) {
    state.printBox = context;
    renderShell();
  }
  window.addEventListener('afterprint', () => {
    if (!state.printBox) return;
    state.printBox = null;
    renderShell();
  });

  app.addEventListener('click', async (event) => {
    const route = event.target.closest('[data-route]');
    if (route) return navigate(route.dataset.route);
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action } = button.dataset;
    try {
      if (action === 'logout') {
        await api('/api/auth/logout', json('POST', {}));
        state.user = null;
        renderAuth('login');
      } else if (action === 'shortcuts') {
        state.shortcutsOpen = true; renderShell();
      } else if (action === 'theme-toggle') {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        localStorage.setItem('stock-locator-theme', state.theme);
        renderShell();
      } else if (action === 'close-dialog') {
        closeDialogs();
      } else if (action === 'new-user') {
        state.newUserOpen = true; renderShell();
        await loadCrew();
        document.querySelector('#app-dialog input[name="username"]')?.focus();
      } else if (action === 'new-building') {
        state.newBuildingOpen = true; renderShell();
        document.querySelector('form[data-form="add-building"] input[name="name"]')?.focus();
      } else if (action === 'close-building-form') {
        state.newBuildingOpen = false; renderShell();
      } else if (action === 'manage-select') {
        const kind = button.dataset.kind;
        const id = Number(button.dataset.id);
        state.manageSelection = { kind, id };
        if (kind === 'building') state.manageExpanded.add(`building-${id}`);
        if (kind === 'floor') {
          state.manageExpanded.add(`building-${button.dataset.building}`);
          state.manageExpanded.add(`floor-${id}`);
        }
        if (kind === 'rack') {
          const floor = allFloors().find((entry) => entry.id === Number(button.dataset.floor) || entry.racks.some((rack) => rack.id === id));
          if (floor) {
            state.manageExpanded.add(`building-${floor.building.id}`);
            state.manageExpanded.add(`floor-${floor.id}`);
          }
        }
        renderShell();
      } else if (action === 'tree-toggle') {
        const key = button.dataset.key;
        if (state.manageExpanded.has(key)) state.manageExpanded.delete(key);
        else state.manageExpanded.add(key);
        renderShell();
      } else if (action === 'history-preset') {
        const date = new Date();
        if (button.dataset.preset === 'hour') date.setHours(date.getHours() - 1);
        if (button.dataset.preset === 'today') date.setHours(0, 0, 0, 0);
        if (button.dataset.preset === 'yesterday') {
          date.setDate(date.getDate() - 1);
          date.setHours(18, 0, 0, 0);
        }
        state.historyAt = localDateTime(date);
        await loadHistory();
      } else if (action === 'quick-add-box' || action === 'add-location') {
        const rack = selectedRack();
        const floors = allFloors();
        const candidates = rack ? floors.filter((floor) => floor.racks.some((entry) => entry.id === rack.id)) : floors;
        const empty = collectEmptySlots(candidates, '')[0];
        if (!empty) {
          showToast('No empty slots are available. Add a column or level first.', 'error');
          return;
        }
        openEmptySlot(empty, state.selectedSlot && rack ? {
          item_name: rack.boxes.find((box) => box.level_id === state.selectedSlot.levelId && box.column_id === state.selectedSlot.columnId)?.item_name || '',
          size: rack.boxes.find((box) => box.level_id === state.selectedSlot.levelId && box.column_id === state.selectedSlot.columnId)?.size || '',
          color: rack.boxes.find((box) => box.level_id === state.selectedSlot.levelId && box.column_id === state.selectedSlot.columnId)?.color || ''
        } : null);
      } else if (action === 'detail-back') {
        state.selectedRackId = null; state.selectedSlot = null; state.selectedResult = null; state.timeline = []; persistWorkspaceSelection(); renderShell();
      } else if (action === 'detail-tab') {
        state.detailTab = button.dataset.tab;
        if (['history', 'timeline'].includes(state.detailTab) && state.selectedSlot) {
          const timeline = await api(historyTimelineUrl(state.selectedSlot.levelId, state.selectedSlot.columnId));
          state.timeline = timeline.events;
        }
        renderShell();
      } else if (action === 'stock-filter') {
        state.stockFilter = button.dataset.filter;
        renderShell();
      } else if (action === 'locate-empty') {
        const floor = allFloors().find((entry) => entry.id === Number(button.dataset.floor));
        const rack = floor?.racks.find((entry) => entry.id === Number(button.dataset.rack));
        const level = rack?.levels.find((entry) => entry.id === Number(button.dataset.level));
        const column = rack?.columns.find((entry) => entry.id === Number(button.dataset.column));
        if (floor && rack && level && column) {
          state.stockFilter = 'all';
          openEmptySlot({ floor, rack, level, column });
        }
      } else if (action === 'focus-floor') {
        state.focusFloorId = Number(button.dataset.floor); state.selectedRackId = null; state.selectedSlot = null; persistWorkspaceSelection(); renderShell();
      } else if (action === 'clear-rack') {
        state.selectedRackId = null; state.selectedSlot = null; state.timeline = []; persistWorkspaceSelection(); renderShell();
      } else if (action === 'rack-select') {
        if (!event.target.closest('[data-action="slot-select"]')) {
          state.focusFloorId = Number(button.dataset.floor); state.selectedRackId = Number(button.dataset.rack); state.selectedSlot = null; state.detailTab = 'location'; state.timeline = []; persistWorkspaceSelection(); renderShell();
        }
      } else if (action === 'slot-select') {
        event.stopPropagation();
        state.focusFloorId = allFloors().find((floor) => floor.racks.some((rack) => rack.id === Number(button.dataset.rack)))?.id || state.focusFloorId;
        state.selectedRackId = Number(button.dataset.rack);
        state.selectedSlot = { rackId: state.selectedRackId, levelId: Number(button.dataset.level), columnId: Number(button.dataset.column) };
        state.detailTab = 'location';
        const timeline = await api(historyTimelineUrl(button.dataset.level, button.dataset.column));
        state.timeline = timeline.events;
        persistWorkspaceSelection();
        renderShell();
      } else if (action === 'locate-box') {
        event.stopPropagation();
        closeSuggestions();
        state.activeBoxId = Number(button.dataset.box);
        state.focusFloorId = Number(button.dataset.floor);
        state.selectedRackId = Number(button.dataset.rack);
        state.selectedSlot = { rackId: state.selectedRackId, levelId: Number(button.dataset.level), columnId: Number(button.dataset.column) };
        state.detailTab = 'location';
        persistWorkspaceSelection();
        renderShell();
      } else if (action === 'add-level' || action === 'add-column') {
        await api(`/api/layout/racks/${button.dataset.rack}/${action === 'add-level' ? 'levels' : 'columns'}`, json('POST', {}));
        await refreshPage(); showToast(action === 'add-level' ? 'Level added.' : 'Column added.');
      } else if (action === 'delete-layout') {
        confirm('This action cannot be undone. Warehouse locations containing boxes cannot be deleted.', 'Delete location', {
          kind: 'delete-layout', url: `/api/layout/${button.dataset.kind}/${button.dataset.id}`, method: 'DELETE'
        });
      } else if (action === 'edit-box') {
        const context = findBoxContext(button.dataset.box);
        if (context) openBoxDialog('edit', context);
      } else if (action === 'move-box') {
        const context = findBoxContext(button.dataset.box);
        if (context) openBoxDialog('move', context);
      } else if (action === 'print-label') {
        const context = findBoxContext(button.dataset.box);
        if (context) startPrint(context);
      } else if (action === 'clear-box') {
        confirm('This removes the box from stock and records the change in history.', 'Clear box', {
          kind: 'clear-box', url: `/api/boxes/${button.dataset.box}`, method: 'DELETE'
        });
      } else if (action === 'load-timeline') {
        const data = await api(historyTimelineUrl(button.dataset.level, button.dataset.column));
        state.timeline = data.events; renderShell();
      } else if (action === 'history-slot-select') {
        const localDayStart = `${state.historyAt.slice(0, 10)}T00:00:00`;
        const params = new URLSearchParams({
          level_id: button.dataset.level,
          column_id: button.dataset.column,
          at: toIsoInstant(state.historyAt),
          dayStart: toIsoInstant(localDayStart)
        });
        const data = await api(`/api/history/timeline?${params}`);
        state.historyTimeline = data.events; renderShell();
      } else if (action === 'reset-password') {
        state.passwordDialog = { id: Number(button.dataset.id), username: button.dataset.name };
        renderShell();
        document.querySelector('#app-dialog input[name="password"]')?.focus();
      }
    } catch (error) { handleError(error); }
  });
  app.addEventListener('change', async (event) => {
    const select = event.target.closest('[data-action="role-change"]');
    if (!select) {
      const filter = event.target.closest('[data-filter]');
      if (!filter) return;
      if (filter.dataset.filter === 'building') {
        state.buildingFilter = filter.value;
        state.floorFilter = '';
        const available = allFloors().find((floor) => !filter.value || String(floor.building_id) === filter.value);
        if (available) state.focusFloorId = available.id;
      } else if (filter.dataset.filter === 'floor') {
        state.floorFilter = filter.value;
        if (filter.value) state.focusFloorId = Number(filter.value);
      } else if (filter.dataset.filter === 'color') {
        state.colorFilter = filter.value;
      } else if (filter.dataset.filter === 'stock') {
        state.stockFilter = filter.value;
      }
      renderShell();
      return;
    }
    try {
      await api(`/api/auth/crew/${select.dataset.id}/role`, json('PATCH', { role: select.value }));
      if (Number(select.dataset.id) === state.user.id) {
        const current = await api('/api/auth/me');
        state.user = current.user;
        if (state.user.role !== 'admin') state.route = 'find';
      }
      await loadCrew();
      if (state.route !== currentRoute()) location.hash = '#find';
      showToast('Role updated.');
    } catch (error) { handleError(error); await loadCrew(); }
  });
  app.addEventListener('submit', async (event) => {
    const form = event.target.closest('form[data-form], #history-form');
    if (!form) return;
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form).entries());
    try {
      if (form.id === 'history-form') {
        state.historyFloorId = Number(values.floor_id); state.historyAt = parseDateTimeDisplay(values.at);
        await loadHistory();
        return;
      }
      const type = form.dataset.form;
      if (type === 'add-building') await api('/api/layout/buildings', json('POST', values));
      if (type === 'add-floor') await api(`/api/layout/buildings/${form.dataset.building}/floors`, json('POST', values));
      if (type === 'add-rack') await api(`/api/layout/floors/${form.dataset.floor}/racks`, json('POST', values));
      if (type === 'update-location') await api(`/api/layout/${form.dataset.kind}/${form.dataset.id}`, json('PATCH', values));
      if (type === 'update-rack') await api(`/api/layout/racks/${form.dataset.id}`, json('PATCH', values));
      if (type === 'box') {
        const dialog = state.boxDialog;
        const body = {
          item_name: values.item_name, size: values.size, color: values.color,
          quantity: Number(values.quantity)
        };
        if (values.box_code) body.box_code = values.box_code;
        if (dialog.mode === 'add') {
          body.slot_level_id = dialog.level.id;
          body.slot_column_id = dialog.column.id;
          await api('/api/boxes', json('POST', body));
        } else {
          if (dialog.mode === 'move') {
            const [levelId, columnId] = values.slot.split(':').map(Number);
            body.slot_level_id = levelId;
            body.slot_column_id = columnId;
          }
          await api(`/api/boxes/${dialog.box.id}`, json('PATCH', body));
        }
        state.boxDialog = null;
        state.pendingBox = null;
        await refreshPage();
        showToast(dialog.mode === 'add' ? 'Box added.' : dialog.mode === 'move' ? 'Box moved.' : 'Box updated.');
        return;
      }
      if (type === 'add-user') {
        await api('/api/auth/crew', json('POST', values));
        state.newUserOpen = false;
        renderShell();
        await loadCrew(); showToast('Account created. The user will change their password at first sign-in.');
        return;
      }
      if (type === 'reset-password') {
        const { id } = state.passwordDialog;
        await api(`/api/auth/crew/${id}/reset-password`, json('POST', values));
        state.passwordDialog = null;
        renderShell();
        await loadCrew(); showToast('Password reset. The user must change it at sign-in.');
        return;
      }
      if (type === 'confirm') {
        const action = state.confirmAction;
        await api(action.url, { method: action.method });
        state.confirmAction = null;
        if (action.kind === 'clear-box') state.timeline = [];
        await refreshPage();
        showToast(action.kind === 'clear-box' ? 'Box cleared.' : 'Location deleted.');
        return;
      }
      if (type === 'add-building') state.newBuildingOpen = false;
      await refreshPage();
      showToast(type === 'update-location' || type === 'update-rack' ? 'Location updated.' : 'Warehouse location added.');
    } catch (error) { handleError(error); }
  });
  app.addEventListener('input', (event) => {
    if (event.target.id !== 'part-search') return;
    if (state.query !== event.target.value) state.selectedResult = null;
    state.query = event.target.value;
    window.clearTimeout(state.searchTimer);
    if (state.query.trim().length < 2) {
      const position = event.target.selectionStart;
      state.results = [];
      closeSuggestions();
      renderShell();
      const input = document.getElementById('part-search');
      input?.focus();
      input?.setSelectionRange(position, position);
      return;
    }
    state.searchTimer = window.setTimeout(() => search(state.query, true), 120);
  });
  app.addEventListener('keydown', async (event) => {
    const editable = event.target.matches('input, textarea, select, [contenteditable="true"]');
    if (!editable && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.key === '/') {
        event.preventDefault();
        document.getElementById('part-search')?.focus();
      } else if (event.key.toLowerCase() === 'n' && canWrite()) {
        const empty = collectEmptySlots(allFloors(), '')[0];
        if (empty) openEmptySlot(empty);
        else showToast('No empty slots are available. Add a column or level first.', 'error');
      } else if (event.key === '?') {
        event.preventDefault();
        state.shortcutsOpen = true; renderShell();
      }
    }
    if (event.target.id === 'part-search') {
      const options = [...document.querySelectorAll('#search-suggestions [role="option"]')];
      let active = options.findIndex((option) => option.getAttribute('aria-selected') === 'true');
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        active = event.key === 'ArrowDown' ? Math.min(active + 1, options.length - 1) : Math.max(active - 1, 0);
        options.forEach((option, index) => option.setAttribute('aria-selected', String(index === active)));
        event.target.setAttribute('aria-activedescendant', options[active]?.id || '');
      } else if (event.key === 'Escape') closeSuggestions();
      else if (event.key === 'Enter') {
        event.preventDefault();
        if (active >= 0 && options[active]) options[active].click();
        else search(state.query, false);
      }
    } else if (event.key === 'Enter' && event.target.matches('.result-row, [data-action="slot-select"]')) {
      event.preventDefault(); event.target.click();
    }
  });
  app.addEventListener('click', (event) => {
    const suggestion = event.target.closest('#search-suggestions [role="option"]');
    if (suggestion) {
      state.query = document.getElementById('part-search')?.value || '';
      state.selectedResult = Number(suggestion.dataset.result);
      closeSuggestions();
      showResults(suggestion.dataset.result);
    }
    const result = event.target.closest('[data-result]');
    if (result && !event.target.closest('.location-chip')) {
      state.selectedResult = Number(result.dataset.result);
      const item = state.results.find((entry) => entry.result_number === state.selectedResult);
      if (item?.locations[0]) showResults(item.result_number);
    }
    if (event.target.id === 'history-floor') state.historyFloorId = Number(event.target.value);
  });

  function openEmptySlot(slot, pendingBox = null) {
    state.focusFloorId = slot.floor.id;
    state.selectedRackId = slot.rack.id;
    state.selectedSlot = { rackId: slot.rack.id, levelId: slot.level.id, columnId: slot.column.id };
    state.pendingBox = pendingBox;
    state.detailTab = 'box';
    state.route = 'find';
    if (location.hash.split('/')[0] !== '#find') location.hash = '#find';
    persistWorkspaceSelection();
    openBoxDialog('add', { ...slot, pending: pendingBox });
  }
  function selectedRack() {
    return allFloors().flatMap((floor) => floor.racks).find((rack) => rack.id === state.selectedRackId);
  }
  async function search(query, autocomplete) {
    try {
      const exactBox = allFloors().flatMap((floor) => floor.racks.flatMap((rack) =>
        rack.boxes.map((box) => ({ floor, rack, box }))))
        .find((entry) => entry.box.box_code.toLowerCase() === String(query).trim().toLowerCase());
      if (exactBox) {
        const { floor, rack, box } = exactBox;
        state.results = [];
        state.query = '';
        state.selectedResult = null;
        state.focusFloorId = floor.id;
        state.selectedRackId = rack.id;
        state.selectedSlot = { rackId: rack.id, levelId: box.level_id, columnId: box.column_id };
        state.detailTab = 'location';
        closeSuggestions();
        persistWorkspaceSelection();
        renderShell();
        return;
      }
      const data = await api(`/api/search?q=${encodeURIComponent(query)}&limit=${autocomplete ? 8 : 50}`);
      state.results = data.results;
      if (state.results[0]?.locations[0]) state.focusFloorId = state.results[0].locations[0].floor_id;
      if (autocomplete) {
        const input = document.getElementById('part-search');
        const container = document.getElementById('search-suggestions');
        container.innerHTML = state.results.map((result, index) => `<div id="suggestion-${index}" role="option" aria-selected="false" data-result="${result.result_number}" class="suggestion">
          <span>${escapeHtml(result.item_name)} · ${escapeHtml([result.size, result.color].filter(Boolean).join(' · '))}</span><small>${result.quantity} total</small></div>`).join('');
        container.classList.toggle('open', state.results.length > 0);
        input?.setAttribute('aria-expanded', String(state.results.length > 0));
      } else {
        state.selectedResult = state.results[0]?.result_number || null;
        if (state.selectedResult) showResults(state.selectedResult);
        else renderShell();
      }
    } catch (error) { handleError(error); }
  }
  function closeSuggestions() {
    const container = document.getElementById('search-suggestions');
    const input = document.getElementById('part-search');
    container?.classList.remove('open');
    input?.setAttribute('aria-expanded', 'false');
    input?.removeAttribute('aria-activedescendant');
  }
  function showResults(resultNumber) {
    const result = state.results.find((entry) => entry.result_number === Number(resultNumber));
    if (result?.locations[0]) {
      const match = result.locations[0];
      state.selectedResult = result.result_number;
      state.focusFloorId = match.floor_id;
      state.selectedRackId = match.rack_id;
      state.selectedSlot = { rackId: match.rack_id, levelId: match.level_id, columnId: match.column_id };
      state.detailTab = 'location';
      persistWorkspaceSelection();
    }
    renderShell();
  }
  start();
})();
