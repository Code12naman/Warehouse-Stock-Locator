(() => {
  const app = document.getElementById('app');
  const toast = document.getElementById('toast');
  const state = {
    user: null, route: 'find', layout: { buildings: [] }, results: [], suggestions: [],
    selectedRackId: null, selectedSlot: null, selectedResult: null, focusFloorId: null,
    historyFloorId: null, historyAt: '', historyLayout: null, timeline: [], searchTimer: null,
    detailTab: 'location', buildingFilter: '', floorFilter: '', colorFilter: '', stockFilter: 'all',
    pendingBox: null
  };
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const allFloors = (layout = state.layout) => (layout.buildings || []).flatMap((building) =>
    (building.floors || []).map((floor) => ({ ...floor, building })));
  const allRacks = (floor) => floor.racks || [];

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
      throw error;
    }
    return data;
  }
  const json = (method, body) => ({ method, body: JSON.stringify(body || {}) });
  function showToast(message, type = 'success') {
    toast.textContent = message;
    toast.className = `show ${type}`;
    window.clearTimeout(showToast.timeout);
    showToast.timeout = window.setTimeout(() => { toast.className = ''; }, 2600);
  }
  function handleError(error) { showToast(error.message, 'error'); }
  function navigate(route) {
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
    } catch (error) { handleError(error); }
  }
  window.addEventListener('hashchange', () => {
    if (!state.user) return;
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
    const title = setup ? 'Set up Stock Locator' : password ? 'Change your password' : 'Sign in';
    const copy = setup
      ? 'Create the first administrator account to initialize this warehouse.'
      : password ? 'A password change is required before you continue.' : 'Use your warehouse account to continue.';
    app.innerHTML = `
      <main class="auth-wrap"><section class="auth-card" aria-labelledby="auth-title">
        <div class="brand"><span class="brand-mark"></span>Stock Locator</div>
        ${renderWarehouseIllustration('login')}
        <h1 id="auth-title">${title}</h1><p>${copy}</p>
        <form class="auth-form" id="auth-form">
          ${setup ? '<div class="field"><label for="username">Administrator username</label><input id="username" name="username" autocomplete="username" required minlength="3" maxlength="32"></div>' : ''}
          ${password ? '<div class="field"><label for="currentPassword">Current password</label><input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" required></div>' : ''}
          ${!password && !setup ? '<div class="field"><label for="username">Username</label><input id="username" name="username" autocomplete="username" required></div>' : ''}
          ${password ? '' : '<div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="' + (setup ? 'new-password' : 'current-password') + '" minlength="10" required></div>'}
          ${password ? '<div class="field"><label for="newPassword">New password</label><input id="newPassword" name="newPassword" type="password" autocomplete="new-password" minlength="10" required></div>' : ''}
          <div class="auth-message" id="auth-message">${escapeHtml(message)}</div>
          <button class="button primary" type="submit">${setup ? 'Create administrator' : password ? 'Save password' : 'Sign in'}</button>
        </form>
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
      } catch (error) { msg.textContent = error.message; }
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
    app.innerHTML = `
      <div class="app-shell">
        <aside class="sidebar">
          <div class="brand"><span class="brand-mark">${icon('warehouse')}</span><span class="brand-name">Stock Locator</span></div>
          <div class="profile"><span class="avatar">${escapeHtml(initials || 'SL')}</span><span class="profile-copy"><strong>${escapeHtml(state.user.username)}</strong><small>${escapeHtml(state.user.role)}</small></span></div>
          <nav class="nav" aria-label="Main navigation">
            ${nav.map((item) => `<button type="button" aria-label="${item[0].toUpperCase() + item.slice(1)}" class="${state.route === item ? 'active' : ''}" data-route="${item}">${icon(item)}<span>${item[0].toUpperCase() + item.slice(1)}</span>${item === 'history' && state.timeline.length ? `<small class="nav-count">${state.timeline.length}</small>` : ''}</button>`).join('')}
          </nav>
          <div class="sidebar-bottom">
            ${canWrite() ? `<button type="button" class="button primary add-box-button" data-action="quick-add-box">${icon('plus')}<span>+ Add box</span></button>` : ''}
            <button type="button" class="signout-link" data-action="logout">${icon('logout')}<span>Sign out</span></button>
          </div>
        </aside>
        <main class="main" id="page-main">${renderPage()}</main>
      </div>`;
  }
  function renderPage() {
    if (state.route === 'manage') return `<div class="standard-page">${renderManage()}</div>`;
    if (state.route === 'history') return `<div class="standard-page">${renderHistory()}</div>`;
    if (state.route === 'crew') return `<div class="standard-page">${renderCrew()}</div>`;
    return renderFind();
  }

  function renderFind() {
    const floors = allFloors();
    const availableFloors = floors.filter((floor) => !state.buildingFilter || String(floor.building_id) === String(state.buildingFilter));
    const focusedFloor = availableFloors.find((floor) => floor.id === state.focusFloorId) || floors.find((floor) => floor.id === state.focusFloorId) || availableFloors[0] || floors[0];
    const rackSelected = focusedFloor && allRacks(focusedFloor).find((rack) => rack.id === state.selectedRackId);
    const shownResults = state.results.filter((result) =>
      (!state.buildingFilter || result.locations.some((location) => String(location.building_id) === String(state.buildingFilter))) &&
      (!state.floorFilter || result.locations.some((location) => String(location.floor_id) === String(state.floorFilter))) &&
      (!state.colorFilter || result.color.toLowerCase() === state.colorFilter.toLowerCase())
    );
    const emptySlots = state.stockFilter === 'empty' ? collectEmptySlots(availableFloors, state.query) : [];
    const displayResults = state.stockFilter === 'empty' ? [] : shownResults;
    const colors = [...new Set(floors.flatMap((floor) => floor.racks.flatMap((rack) => rack.boxes.map((box) => box.color).filter(Boolean))))].sort();
    return `
      <div class="workspace-grid">
        <section class="middle-column" aria-label="Find stock and results">
          <div class="middle-inner">
            <div class="page-heading"><div><span class="eyebrow">WAREHOUSE INVENTORY</span><h1>Find stock</h1></div><span class="heading-mark">${icon('search')}</span></div>
            <div class="search-wrap">
              <label class="sr-only" for="part-search">Search part name, size, color, or box code</label>
              <span class="search-icon">${icon('search')}</span>
              <input id="part-search" class="search-input" type="search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="search-suggestions" placeholder="Search parts, size, color, box ID" value="${escapeHtml(state.query || '')}">
              <div class="suggestions" id="search-suggestions" role="listbox"></div>
            </div>
            <div class="filters" aria-label="Stock filters">
              <label class="filter-chip ${state.buildingFilter ? 'active' : ''}">${icon('building')}<select aria-label="Building filter" data-filter="building"><option value="">Building</option>${state.layout.buildings.map((building) => `<option value="${building.id}" ${String(building.id) === String(state.buildingFilter) ? 'selected' : ''}>${escapeHtml(building.code)}</option>`).join('')}</select><span class="filter-count">${state.layout.buildings.length}</span></label>
              <label class="filter-chip ${state.floorFilter ? 'active' : ''}">${icon('layers')}<select aria-label="Floor filter" data-filter="floor"><option value="">Floor</option>${availableFloors.map((floor) => `<option value="${floor.id}" ${String(floor.id) === String(state.floorFilter) ? 'selected' : ''}>${escapeHtml(floor.code)}</option>`).join('')}</select><span class="filter-count">${availableFloors.length}</span></label>
              <label class="filter-chip ${state.colorFilter ? 'active' : ''}">${icon('palette')}<select aria-label="Color filter" data-filter="color"><option value="">Color</option>${colors.map((color) => `<option value="${escapeHtml(color)}" ${color === state.colorFilter ? 'selected' : ''}>${escapeHtml(color)}</option>`).join('')}</select><span class="filter-count">${colors.length}</span></label>
              <div class="filter-toggle" aria-label="Stock status">
                <button class="${state.stockFilter === 'all' ? 'selected' : ''}" data-action="stock-filter" data-filter="all">All <span>${shownResults.length + (state.stockFilter === 'empty' ? emptySlots.length : 0)}</span></button>
                <button class="${state.stockFilter === 'in-stock' ? 'selected' : ''}" data-action="stock-filter" data-filter="in-stock">In stock</button>
                <button class="${state.stockFilter === 'empty' ? 'selected' : ''}" data-action="stock-filter" data-filter="empty">Empty <span>${emptySlots.length}</span></button>
              </div>
            </div>
            <div class="results-heading"><div><h2>Parts</h2><span>${state.stockFilter === 'empty' ? emptySlots.length : displayResults.length} results</span></div><span class="mono-label">${escapeHtml(focusedFloor ? `${focusedFloor.building.code} · ${focusedFloor.code}` : 'NO LOCATION')}</span></div>
            <div class="result-list">
              ${state.stockFilter === 'empty'
                ? emptySlots.map(renderEmptySlotCard).join('') || `<div class="empty-state">${renderWarehouseIllustration('empty-search')}<p>No empty slots on this floor.</p></div>`
                : displayResults.map(renderResult).join('') || `<div class="empty-state">${renderWarehouseIllustration('empty-search')}<p>${state.query ? 'No parts match this search.' : 'Search by part name, size, color, or box ID.'}</p></div>`}
            </div>
          </div>
        </section>
        ${renderDetailColumn(focusedFloor, rackSelected)}
      </div>`;
  }
  function renderResult(result) {
    const selected = state.selectedResult === result.result_number ? 'selected' : '';
    const locations = result.locations.map((location) =>
      `<button class="location-chip ${location.box_id === state.activeBoxId ? 'match' : ''}" data-action="locate-box" data-box="${location.box_id}" data-floor="${location.floor_id}" data-rack="${location.rack_id}" data-level="${location.level_id}" data-column="${location.column_id}">${escapeHtml(location.location_code)}</button>`
    ).join('');
    const low = result.quantity < 10;
    return `<article class="result-row ${selected}" data-result="${result.result_number}">
      <div class="result-card-top"><div><h3>${escapeHtml(result.item_name)}</h3><span class="result-meta">${escapeHtml([result.size, result.color].filter(Boolean).join(' · ') || 'No size or color specified')}</span></div><span class="part-icon">${partIllustration(result.item_name)}</span></div>
      <div class="result-location">${escapeHtml(result.locations[0]?.location_code || '')}</div>
      <div class="result-card-bottom"><strong class="result-quantity">${escapeHtml(result.quantity)} <small>pcs</small></strong><span class="result-count">${result.locations.length} location${result.locations.length === 1 ? '' : 's'}</span><span class="status-tag ${low ? 'low' : 'in-stock'}">${low ? 'Low' : 'In stock'}</span></div>
      <div class="location-chips">${locations}</div>
    </article>`;
  }

  function renderEmptySlotCard(slot) {
    return `<article class="result-row empty-result" data-action="locate-empty" data-floor="${slot.floor.id}" data-rack="${slot.rack.id}" data-level="${slot.level.id}" data-column="${slot.column.id}">
      <div class="result-card-top"><div><h3>Empty slot</h3><span class="result-meta">${escapeHtml(slot.floor.building.code)} · ${escapeHtml(slot.floor.code)}</span></div><span class="part-icon">${partIllustration('box')}</span></div>
      <div class="result-location">${escapeHtml(slot.rack.code)}-C${slot.column.idx}-${levelLetter(slot.level.idx)}</div>
      <div class="result-card-bottom"><span class="status-tag empty-tag">Available</span><span class="result-count">Ready for stock</span></div></article>`;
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
    const slot = getSelectedSlot(rack);
    const box = slot?.box;
    const locationCode = slot ? formatLocationText(floor, rack, slot.level, slot.column) : rack ? `${floor.building.code} · ${floor.code} · ${rack.code}` : floor ? `${floor.building.code} · ${floor.code}` : 'Warehouse location';
    const status = box ? box.quantity < 10 ? 'Low' : 'In stock' : slot ? 'Empty' : 'Select a location';
    const capacity = rack ? getCapacity(rack) : { used: 0, total: 0, percent: 0 };
    const tab = state.detailTab || 'location';
    return `<section class="detail-column ${rack ? 'detail-open' : ''}" aria-label="Location details">
      <header class="detail-header">
        <button type="button" class="mobile-back" data-action="detail-back" aria-label="Back to results">${icon('back')}</button>
        <div class="detail-heading"><span class="eyebrow">SELECTED LOCATION</span><h2 class="location">${escapeHtml(locationCode)}</h2></div>
        <span class="status-tag ${box ? box.quantity < 10 ? 'low' : 'in-stock' : 'empty-tag'}">${status}</span>
        <div class="detail-header-actions">${box && canWrite() ? `<button class="button secondary" data-action="edit-box" data-box="${box.id}">Edit</button><button class="button danger-fill" data-action="clear-box" data-box="${box.id}">Clear</button>` : slot && canWrite() ? `<button class="button primary" data-action="add-location">+ Add box</button>` : ''}</div>
      </header>
      <nav class="detail-tabs" aria-label="Location detail tabs">
        ${['location', 'box', 'history', 'timeline'].map((name) => `<button class="${tab === name ? 'active' : ''}" data-action="detail-tab" data-tab="${name}">${name === 'box' ? 'Box details' : name[0].toUpperCase() + name.slice(1)}</button>`).join('')}
      </nav>
      <div class="detail-content">
        ${tab === 'location' ? renderLocationTab(floor, rack, slot, capacity) : ''}
        ${tab === 'box' ? renderBoxTab(rack) : ''}
        ${tab === 'history' || tab === 'timeline' ? `<section class="detail-section"><div class="section-title"><h3>${tab === 'history' ? 'Recent changes' : 'Slot timeline'}</h3><span class="subheading">Newest first</span></div>${state.timeline.length ? renderTimeline(state.timeline) : '<div class="empty-note">Select a slot to load its change history.</div>'}</section>` : ''}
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
    return `${floor.building.code} · ${floor.code} · ${rack.code}-C${column.idx}-${levelLetter(level.idx)}`;
  }

  function renderLocationTab(floor, rack, slot, capacity) {
    if (!floor) return `<div class="empty-state">${renderWarehouseIllustration('empty-search')}<p>Add a building and floor in Manage to start locating stock.</p></div>`;
    if (!rack) return `<section class="detail-section floor-overview">
      <div class="section-title"><h3>${escapeHtml(floor.building.code)} · ${escapeHtml(floor.code)} floor plan</h3><span class="subheading">Select a rack to inspect slots</span></div>
      ${renderFloorPlan(floor)}
      <div class="floor-strip">${allFloors().map((entry) => `<button class="floor-button ${entry.id === floor.id ? 'active' : ''}" data-action="focus-floor" data-floor="${entry.id}">${escapeHtml(entry.building.code)} · ${escapeHtml(entry.code)}</button>`).join('')}</div>
    </section>`;
    const box = slot?.box;
    return `<section class="detail-section">
      <div class="capacity-heading"><div><span class="eyebrow">RACK CAPACITY</span><h3>${escapeHtml(rack.code)} · ${capacity.used} of ${capacity.total} slots occupied</h3></div><span class="capacity-percentage">${capacity.percent}%</span></div>
      <div class="capacity-bar" role="progressbar" aria-label="Rack capacity" aria-valuenow="${capacity.percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${capacity.percent}%"></span></div>
      <div class="rack-toolbar"><strong>Rack view</strong><span>${escapeHtml(floor.building.code)} · ${escapeHtml(floor.code)}</span><button class="button small secondary" data-action="clear-rack">Floor plan</button></div>
      <div class="rack-scroll"><div class="rack-map">${renderRack(rack, floor, false)}</div></div>
    </section>
    ${box ? renderOtherLocations(box, rack) : slot ? `<section class="detail-section"><div class="section-title"><h3>Selected slot</h3><span class="status-tag empty-tag">Available</span></div>${renderBoxTab(rack)}</section>` : ''}`;
  }

  function renderBoxTab(rack) {
    if (!rack) return '<div class="empty-note">Choose a rack on the floor plan to view its boxes.</div>';
    return `<section class="detail-section box-detail-section">${renderRackDetails(rack)}</section>`;
  }

  function renderOtherLocations(box) {
    const matches = state.results.find((result) =>
      result.item_name.toLowerCase() === box.item_name.toLowerCase() &&
      result.size.toLowerCase() === box.size.toLowerCase() &&
      result.color.toLowerCase() === box.color.toLowerCase()
    );
    const locations = (matches?.locations || []).filter((entry) => entry.box_id !== box.id);
    return `<section class="detail-section other-locations">
      <div class="section-title"><h3>Other locations of this part</h3><span class="subheading">${locations.length} other</span></div>
      <div class="other-location-row">
        ${locations.map((entry) => `<button class="other-location-card" data-action="locate-box" data-box="${entry.box_id}" data-floor="${entry.floor_id}" data-rack="${entry.rack_id}" data-level="${entry.level_id}" data-column="${entry.column_id}"><span class="location">${escapeHtml(entry.location_code)}</span><strong>${escapeHtml(entry.quantity)} pcs</strong></button>`).join('')}
        ${canWrite() ? `<button class="add-location-card" data-action="add-location">${icon('plus')}<span>Add location</span></button>` : ''}
      </div>
    </section>`;
  }

  function renderFloorPlan(floor) {
    const racks = allRacks(floor);
    if (!racks.length) return `<div class="empty-note">${renderWarehouseIllustration('empty-search')}<p>No racks on this floor yet.</p></div>`;
    const width = Math.max(420, racks.length * 140 + 50);
    return `<div class="floor-plan-scroll"><svg class="floor-plan" viewBox="0 0 ${width} 220" role="img" aria-label="${escapeHtml(floor.name)} rack floor plan">
      <path d="M22 165 205 35h${Math.max(160, width - 260)}l-20 130-185 30z" class="floor-plane"/>
      ${racks.map((rack, index) => {
        const x = 70 + index * 138;
        const y = 55 + (index % 2) * 32;
        const matching = state.results.flatMap((result) => result.locations).filter((entry) => entry.rack_id === rack.id).length;
        return `<g class="plan-rack ${matching ? 'has-match' : ''}" data-action="rack-select" data-rack="${rack.id}" data-floor="${floor.id}" tabindex="0" role="button" aria-label="Open rack ${escapeHtml(rack.code)}">
          <path d="M${x} ${y + 34}l42-26 60 14-42 28z" class="plan-roof"/>
          <path d="M${x} ${y + 34}v57l60 16V50z" class="plan-front"/>
          <path d="M${x + 60} ${y + 50}v57l42-27V34z" class="plan-side"/>
          <path d="M${x + 7} ${y + 48}h45M${x + 7} ${y + 63}h45M${x + 7} ${y + 78}h45" class="plan-beam"/>
          <text x="${x + 28}" y="${y + 125}" class="plan-label">${escapeHtml(rack.code)}</text>
          ${matching ? `<circle cx="${x + 96}" cy="${y + 18}" r="13" class="plan-badge"/><text x="${x + 96}" y="${y + 22}" class="plan-badge-text">${matching}</text>` : ''}
        </g>`;
      }).join('')}
    </svg></div>`;
  }
  function renderRack(rack, floor, historical, changedIds = []) {
    const levels = [...(rack.levels || [])].sort((a, b) => a.idx - b.idx);
    const columns = [...(rack.columns || [])].sort((a, b) => a.idx - b.idx);
    const rowHeight = 58;
    const colWidth = 88;
    const width = Math.max(170, columns.length * colWidth + 76);
    const height = Math.max(100, levels.length * rowHeight + 60);
    const matchNumber = new Map();
    if (!historical) {
      for (const result of state.results) {
        for (const location of result.locations) {
          if (location.rack_id === rack.id) matchNumber.set(location.box_id, result.result_number);
        }
      }
    }
    const boxIndex = new Map((rack.boxes || []).map((box) => [`${box.level_id}-${box.column_id}`, box]));
    let markup = `<svg class="rack-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Rack ${escapeHtml(rack.code)} shelving">`;
    const left = 40;
    const top = 34;
    const bottom = top + Math.max(1, levels.length) * rowHeight;
    for (const column of columns) {
      const labelX = left + (column.idx - 1) * colWidth + colWidth / 2;
      markup += `<text class="rack-index" x="${labelX}" y="20">${column.idx}</text>`;
    }
    if (levels.length && columns.length) {
      for (const uprightX of [left, left + columns.length * colWidth]) {
        markup += `<rect class="upright" x="${uprightX - 5}" y="${top - 6}" width="10" height="${bottom - top + 8}" rx="2"/>`;
        for (let holeY = top + 3; holeY < bottom; holeY += 11) {
          markup += `<circle class="upright-hole" cx="${uprightX}" cy="${holeY}" r="1.6"/>`;
        }
      }
    }
    for (const level of levels) {
      const row = levels.length - levels.findIndex((entry) => entry.id === level.id) - 1;
      const y = top + (row + 1) * rowHeight;
      markup += `<text class="rack-index level-index" x="17" y="${y - 9}">${escapeHtml(levelLetter(level.idx))}</text>`;
      if (columns.length) markup += `<rect class="beam" x="${left - 4}" y="${y - 7}" width="${columns.length * colWidth + 8}" height="8" rx="2"/>`;
      for (const column of columns) {
        const x = left + (column.idx - 1) * colWidth + 9;
        const box = boxIndex.get(`${level.id}-${column.id}`);
        const matched = box && matchNumber.has(box.id);
        const changed = changedIds.includes(`${level.id}-${column.id}`);
        const itemLabel = box ? shortLabel(box.item_name) : '';
        markup += `<g data-action="${historical ? 'history-slot-select' : 'slot-select'}" data-level="${level.id}" data-column="${column.id}" data-rack="${rack.id}" tabindex="0" role="button" aria-label="${box ? `${escapeHtml(box.item_name)} quantity ${box.quantity}` : 'Empty slot'} column ${column.idx}, level ${escapeHtml(levelLetter(level.idx))}">
          <rect class="slot-hitarea" x="${x - 5}" y="${y - 49}" width="${colWidth - 8}" height="49" fill="transparent"/>
          <rect class="${matched ? 'matched' : box ? 'occupied' : 'empty'} ${state.selectedSlot?.levelId === level.id && state.selectedSlot?.columnId === column.id ? 'slot-current' : ''}" x="${x}" y="${y - 40}" width="${colWidth - 18}" height="32" rx="4"/>`;
        if (box) {
          markup += `<rect class="box-tape" x="${x + 4}" y="${y - 40}" width="7" height="32"/><text class="slot-name" x="${x + 14}" y="${y - 24}">${escapeHtml(itemLabel)}</text><text class="slot-qty" x="${x + 14}" y="${y - 13}">Q ${escapeHtml(box.quantity)}</text>`;
          if (matched) markup += `<circle class="slot-badge" cx="${x + colWidth - 19}" cy="${y - 39}" r="10"/><text class="badge-text" x="${x + colWidth - 19}" y="${y - 39}">${matchNumber.get(box.id)}</text>`;
        } else if (!historical) {
          markup += `<text class="empty-plus" x="${x + (colWidth - 18) / 2}" y="${y - 18}">+</text>`;
        }
        if (changed) markup += `<path class="changed-notch" d="M${x + colWidth - 27} ${y - 40}h9v9z"/>`;
        markup += `<title>${escapeHtml(box ? `${box.item_name} · ${box.quantity} · ${box.box_code}` : 'Empty slot')} · ${escapeHtml(floor.code)} · ${escapeHtml(rack.code)}-C${column.idx}-${levelLetter(level.idx)}</title></g>`;
      }
    }
    markup += '</svg>';
    return `<div class="rack-card ${rack.id === state.selectedRackId ? 'active' : ''}" data-action="rack-select" data-rack="${rack.id}" data-floor="${floor.id}" tabindex="0">
      <div class="rack-label"><span>${escapeHtml(rack.code)}</span><span>${columns.length}C · ${levels.length}L</span></div>${markup}</div>`;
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

  function icon(name) {
    const paths = {
      warehouse: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/><path d="M8 10h.01M12 10h.01M16 10h.01"/>',
      find: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/>',
      manage: '<path d="M4 5h16M4 12h16M4 19h16"/><circle cx="8" cy="5" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="10" cy="19" r="2"/>',
      history: '<path d="M3 11a9 9 0 1 1 2.6 6.4"/><path d="M3 4v7h7M12 7v5l3 2"/>',
      crew: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5a3.5 3.5 0 0 1 0 6.8M18 14a5 5 0 0 1 3.5 5"/>',
      plus: '<path d="M12 5v14M5 12h14"/>',
      logout: '<path d="M10 17l5-5-5-5M15 12H3M12 3h7a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-7"/>',
      search: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/>',
      building: '<path d="M4 21V4l8-2 8 2v17M2 21h20M8 7h1m6 0h1M8 11h1m6 0h1M10 21v-5h4v5"/>',
      layers: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
      palette: '<path d="M12 3a9 9 0 1 0 0 18h1.4a2 2 0 0 0 1.4-3.4 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-3 9 9 0 0 0-9-9Z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7.5" r="1"/><circle cx="15" cy="8" r="1"/>',
      back: '<path d="m15 18-6-6 6-6M9 12h12"/>',
      clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
    };
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.find}</svg>`;
  }

  function partIllustration(name) {
    const label = String(name || '').toLowerCase();
    let drawing;
    if (label.includes('tyre') || label.includes('tire')) {
      drawing = '<circle cx="30" cy="29" r="20" fill="#334155"/><circle cx="30" cy="29" r="11" fill="#DCE8F7"/><circle cx="30" cy="29" r="5" fill="#8A97A8"/><path d="M30 9v5m0 30v5M10 29h5m30 0h5M16 15l4 4m20 20 4 4m0-28-4 4M20 39l-4 4" stroke="#64748B" stroke-width="2"/>';
    } else if (label.includes('chain')) {
      drawing = '<g fill="none" stroke="#8A97A8" stroke-width="5"><path d="M14 18a9 9 0 0 1 13-1l4 4-6 6-4-4a2 2 0 0 0-3 0l-5 5a2 2 0 0 0 0 3l4 4-6 6-4-4a9 9 0 0 1 0-13z"/><path d="M46 40a9 9 0 0 1-13 1l-4-4 6-6 4 4a2 2 0 0 0 3 0l5-5a2 2 0 0 0 0-3l-4-4 6-6 4 4a9 9 0 0 1 0 13z"/></g>';
    } else if (label.includes('brake') || label.includes('lever')) {
      drawing = '<path d="M17 45 26 12q2-6 8-4l8 3-2 6-8-2-9 31z" fill="#8A97A8"/><path d="m31 13 16 2-1 6-17-2" fill="#F5A524"/><circle cx="18" cy="45" r="4" fill="#4C7CC4"/>';
    } else if (label.includes('seat') || label.includes('post')) {
      drawing = '<path d="M29 12h9l5 37H28z" fill="#8A97A8"/><path d="M18 12q2-7 10-7h14q7 0 8 7l-4 4H23z" fill="#1F2937"/><path d="M25 14h21" stroke="#F5A524" stroke-width="3"/>';
    } else {
      drawing = '<path d="m9 20 21-12 21 12-21 12z" fill="#E8C28E"/><path d="M9 20v22l21 12V32z" fill="#D9A86C"/><path d="M51 20v22L30 54V32z" fill="#B9864B"/><path d="M26 10l8 5-8 5" fill="none" stroke="#F5A524" stroke-width="3"/>';
    }
    return `<svg viewBox="0 0 60 60" aria-hidden="true">${drawing}</svg>`;
  }

  function renderWarehouseIllustration(type) {
    const login = type === 'login';
    const history = type === 'no-history';
    const caption = login ? 'Warehouse and forklift' : history ? 'No history recorded' : 'Warehouse stock shelves';
    return `<svg class="warehouse-illustration ${login ? 'login-illustration' : ''}" viewBox="0 0 320 180" role="img" aria-label="${caption}">
      <path d="M22 146h276" stroke="#B8C5D6" stroke-width="2"/>
      <path d="M42 70 122 28l81 42v76H42z" fill="#DCE8F7" stroke="#8EA3BF" stroke-width="2"/>
      <path d="m42 70 80-42 81 42-81 40z" fill="#F5A524"/>
      <path d="M203 70h58v76h-58z" fill="#BFD3EE" stroke="#8EA3BF" stroke-width="2"/>
      <path d="M55 84h17v18H55zm25 0h17v18H80zm25 0h17v18h-17zm25 0h17v18h-17zm25 0h17v18h-17zm25 0h17v18h-17z" fill="#D9A86C" stroke="#B9864B"/>
      <path d="M55 110h17v18H55zm25 0h17v18H80zm25 0h17v18h-17zm25 0h17v18h-17zm25 0h17v18h-17zm25 0h17v18h-17z" fill="#D9A86C" stroke="#B9864B"/>
      <path d="M218 84h14v18h-14zm20 0h14v18h-14zm-20 25h14v18h-14zm20 0h14v18h-14z" fill="#C5D7ED" stroke="#8EA3BF"/>
      ${history ? '<circle cx="261" cy="42" r="21" fill="#fff" stroke="#BFD3EE" stroke-width="3"/><path d="M253 42h16m-8-8v16" stroke="#4C7CC4" stroke-width="2"/>' : '<path d="M231 139h46v-24h-46z" fill="#F5A524" stroke="#B9864B" stroke-width="2"/><path d="M238 115v-15h20l12 15" fill="#BFD3EE" stroke="#4C7CC4" stroke-width="2"/><circle cx="241" cy="142" r="6" fill="#1F2937"/><circle cx="269" cy="142" r="6" fill="#1F2937"/><path d="M225 105v35h5m48-35v35h-5" stroke="#334155" stroke-width="3"/>'}
    </svg>`;
  }
  function renderRackDetails(rack) {
    const levels = [...(rack.levels || [])].sort((a, b) => a.idx - b.idx);
    const columns = [...(rack.columns || [])].sort((a, b) => a.idx - b.idx);
    const boxIndex = new Map((rack.boxes || []).map((box) => [`${box.level_id}-${box.column_id}`, box]));
    const slotMarkup = levels.slice().reverse().flatMap((level) => columns.map((column) => {
      const box = boxIndex.get(`${level.id}-${column.id}`);
      const active = state.selectedSlot?.levelId === level.id && state.selectedSlot?.columnId === column.id;
      return `<button class="slot-select ${active ? 'selected' : ''}" data-action="slot-select" data-level="${level.id}" data-column="${column.id}" data-rack="${rack.id}">
        C${column.idx} · ${levelLetter(level.idx)}${box ? ` · ${escapeHtml(shortLabel(box.item_name))} · ${box.quantity}` : ' · empty'}
      </button>`;
    })).join('');
    return `<div class="detail-grid">
      <section class="detail-panel"><div class="panel-head" style="padding:0 0 10px;border:0"><h3>${escapeHtml(rack.code)} · slots</h3></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:7px">${slotMarkup || '<div class="empty-state">Add a level and column in Manage.</div>'}</div>
      </section>
      <section class="detail-panel" id="slot-details"><h3>Selected slot</h3>${renderSlotDetails(rack)}</section>
    </div>`;
  }
  function renderSlotDetails(rack) {
    if (!state.selectedSlot || state.selectedSlot.rackId !== rack.id) return '<p class="subheading">Select a slot to view its stock and history.</p>';
    const level = rack.levels.find((entry) => entry.id === state.selectedSlot.levelId);
    const column = rack.columns.find((entry) => entry.id === state.selectedSlot.columnId);
    const box = rack.boxes.find((entry) => entry.level_id === level?.id && entry.column_id === column?.id);
    const location = `${rack.code}-C${column?.idx}-${levelLetter(level?.idx)}`;
    if (!box) {
      return `<p class="location">${escapeHtml(location)}</p><p class="subheading">Empty slot</p>
      ${canWrite() ? `<form class="inline-form" data-form="add-box">
        <input type="hidden" name="level_id" value="${level?.id}"><input type="hidden" name="column_id" value="${column?.id}">
        <input name="item_name" placeholder="Part name" value="${escapeHtml(state.pendingBox?.item_name || '')}" required aria-label="Part name">
        <input name="size" placeholder="Size" value="${escapeHtml(state.pendingBox?.size || '')}" aria-label="Size"><input name="color" placeholder="Color" value="${escapeHtml(state.pendingBox?.color || '')}" aria-label="Color">
        <input name="quantity" type="number" min="0" step="1" value="0" aria-label="Quantity" required>
        <button class="button primary small">Add box</button></form>` : ''}
      ${state.timeline.length ? renderTimeline(state.timeline) : ''}`;
    }
    const previous = state.timeline.find((event) => event.before?.item_name);
    return `<p class="location">${escapeHtml(location)} · ${escapeHtml(box.box_code)}</p>
      <h2>${escapeHtml(box.item_name)}</h2><p>${escapeHtml([box.size, box.color].filter(Boolean).join(' · ') || 'No size or color')}</p>
      <p class="quantity">Quantity: ${escapeHtml(box.quantity)}</p><p class="subheading">Updated ${escapeHtml(new Date(box.updated_at).toLocaleString())}</p>
      ${previous ? `<p class="subheading">Previous: ${escapeHtml(previous.before.item_name)} · ${escapeHtml(previous.before.quantity)}</p>` : ''}
      <div class="detail-actions">${canWrite() ? `<button class="button small" data-action="edit-box" data-box="${box.id}">Edit box</button><button class="button small danger" data-action="clear-box" data-box="${box.id}">Clear box</button>` : ''}<button class="button small" data-action="load-timeline" data-level="${level.id}" data-column="${column.id}">Slot timeline</button></div>
      ${state.timeline.length ? renderTimeline(state.timeline) : ''}`;
  }
  function canWrite() { return ['admin', 'manager'].includes(state.user?.role); }
  function renderTimeline(events) {
    if (!events.length) return '<p class="subheading">No recorded changes.</p>';
    return `<div class="timeline" style="margin-top:14px">${events.map((event) => `<div class="event-row">
      <div class="event-time">${escapeHtml(new Date(event.at).toLocaleString())}</div>
      <div class="event-action">${escapeHtml(event.action)} · ${escapeHtml(event.username || 'system')}</div>
      <div class="event-snapshot">${escapeHtml(eventSummary(event))}</div>
    </div>`).join('')}</div>`;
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
    return `<div class="page-heading"><div><h1>Manage warehouse</h1><div class="subheading">Keep the floor plan and stock locations in sync.</div></div></div>
      <div class="manage-layout"><section>${state.layout.buildings.map((building) => renderBuilding(building)).join('') || '<div class="manage-section empty-state">No buildings yet. Create the first building to map your warehouse.</div>'}</section>
      ${canWrite() ? `<section class="manage-section"><h2>New building</h2><form class="inline-form" data-form="add-building">
        <input name="name" placeholder="Building name" required aria-label="Building name"><input name="code" placeholder="Code (B1)" required aria-label="Building code" maxlength="12">
        <button class="button primary">Add building</button></form></section>` : ''}</div>`;
  }
  function renderBuilding(building) {
    const canManage = state.user.role === 'admin' || state.user.role === 'manager';
    return `<section class="manage-section"><div class="manage-row"><div><h2>${escapeHtml(building.name)} <span class="location">${escapeHtml(building.code)}</span></h2></div>
      <div class="manage-actions">${canManage ? `<button class="button small" data-action="rename" data-kind="buildings" data-id="${building.id}" data-name="${escapeHtml(building.name)}" data-code="${escapeHtml(building.code)}">Rename</button>
      <button class="button small danger" data-action="delete-layout" data-kind="buildings" data-id="${building.id}">Delete</button>` : ''}</div></div>
      ${canManage ? `<form class="inline-form" data-form="add-floor" data-building="${building.id}"><input name="name" placeholder="Floor name" required aria-label="Floor name">
      <input name="code" placeholder="Code (F1)" maxlength="12" required aria-label="Floor code"><button class="button small">Add floor</button></form>` : ''}
      ${(building.floors || []).map((floor) => renderFloor(floor, building.id)).join('')}
      </section>`;
  }
  function renderFloor(floor, buildingId) {
    return `<div class="rack-manage"><div class="manage-row"><div><strong>${escapeHtml(floor.name)}</strong> <span class="location">${escapeHtml(floor.code)}</span></div>
      <div class="manage-actions"><button class="button small" data-action="rename" data-kind="floors" data-id="${floor.id}" data-name="${escapeHtml(floor.name)}" data-code="${escapeHtml(floor.code)}">Rename</button>
      <button class="button small danger" data-action="delete-layout" data-kind="floors" data-id="${floor.id}">Delete floor</button></div></div>
      <form class="inline-form" data-form="add-rack" data-floor="${floor.id}"><input name="code" placeholder="Rack code (R1)" maxlength="12" required aria-label="Rack code"><button class="button small">Add rack</button></form>
      ${(floor.racks || []).map((rack) => `<div class="rack-manage"><div class="manage-row"><strong class="location">${escapeHtml(rack.code)}</strong>
        <div class="manage-actions"><button class="button small" data-action="add-level" data-rack="${rack.id}">+ Level</button><button class="button small" data-action="add-column" data-rack="${rack.id}">+ Column</button><button class="button small danger" data-action="delete-layout" data-kind="racks" data-id="${rack.id}">Delete rack</button></div></div>
        <div class="rack-controls">${(rack.columns || []).map((column) => `<span class="location">C${column.idx}</span>${rack.columns.length ? `<button class="column-delete" title="Remove empty column C${column.idx}" data-action="delete-layout" data-kind="columns" data-id="${column.id}">×</button>` : ''}`).join('')}
          <span class="subheading">${rack.levels.length} levels · ${rack.columns.length} columns</span></div></div>`).join('')}
      </div>`;
  }

  function renderHistory() {
    const floors = allFloors();
    return `<div class="page-heading"><div><h1>History</h1><div class="subheading">Reconstruct warehouse stock at a selected date and time.</div></div></div>
      <form class="history-controls" id="history-form">
        <div class="field"><label for="history-floor">Floor</label><select id="history-floor" name="floor_id">${floors.map((floor) => `<option value="${floor.id}" ${String(floor.id) === String(state.historyFloorId) ? 'selected' : ''}>${escapeHtml(floor.building.code)} · ${escapeHtml(floor.code)} · ${escapeHtml(floor.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="history-at">As of</label><input id="history-at" name="at" type="datetime-local" step="1" value="${escapeHtml(state.historyAt || localDateTime())}" required></div>
        <button class="button primary">Show history</button>
      </form>
      ${state.historyLayout ? `<div class="history-note">Amber corner notches mark slots changed on the selected date. Select a filled slot for the full audit timeline.</div>
        ${renderHistoryMap(state.historyLayout)}` : `<div class="empty-state history-empty">${renderWarehouseIllustration('no-history')}<p>Choose a floor and date to reconstruct its stock.</p></div>`}`;
  }
  function renderHistoryMap(history) {
    const floor = history.floor;
    if (!floor) return `<div class="empty-state history-empty">${renderWarehouseIllustration('no-history')}<p>No history for this date.</p></div>`;
    return `<section class="map-panel"><div class="panel-head"><h2>${escapeHtml(floor.building_code)} · ${escapeHtml(floor.code)} · ${escapeHtml(floor.name)}</h2></div>
      <div class="rack-scroll"><div class="rack-map">${floor.racks.map((rack) => renderRack(rack, floor, true, history.changedSlots)).join('') || '<div class="empty-state">No racks were recorded on this floor.</div>'}</div></div>
      ${state.historyTimeline.length ? `<div class="detail-panel"><h3>Slot timeline</h3>${renderTimeline(state.historyTimeline)}</div>` : ''}</section>`;
  }
  function localDateTime() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  }
  async function loadHistory() {
    const floorId = state.historyFloorId;
    if (!floorId) return;
    const selected = document.getElementById('history-at')?.value || state.historyAt || localDateTime();
    state.historyAt = selected;
    try {
      const data = await api(`/api/history/floors/${floorId}?at=${encodeURIComponent(new Date(selected).toISOString())}`);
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
    return `<div class="page-heading"><div><h1>Crew</h1><div class="subheading">Create accounts and manage warehouse access.</div></div></div>
      <section class="manage-section"><h2>New account</h2><form class="inline-form" data-form="add-user">
        <input name="username" placeholder="Username" minlength="3" maxlength="32" required aria-label="Username">
        <input name="password" placeholder="Temporary password (10+ characters)" minlength="10" type="password" required aria-label="Temporary password">
        <select name="role" aria-label="Role"><option value="manager">Manager</option><option value="viewer">Viewer</option><option value="admin">Admin</option></select>
        <button class="button primary">Create account</button></form></section>
      <section class="crew-panel"><div class="panel-head"><h2>Accounts</h2></div><div id="crew-table"><div class="empty-state">Loading accounts…</div></div></section>`;
  }
  async function loadCrew() {
    try {
      const data = await api('/api/auth/crew');
      const target = document.getElementById('crew-table');
      if (!target) return;
      target.innerHTML = `<table class="crew-list"><thead><tr><th>Username</th><th>Role</th><th>Password</th><th>Actions</th></tr></thead><tbody>
      ${data.users.map((user) => `<tr><td>${escapeHtml(user.username)}</td><td><select data-action="role-change" data-id="${user.id}" aria-label="Role for ${escapeHtml(user.username)}">
        ${['admin', 'manager', 'viewer'].map((role) => `<option ${user.role === role ? 'selected' : ''} value="${role}">${role}</option>`).join('')}</select></td>
        <td>${user.must_change_pw ? 'Change required' : 'Set'}</td><td><button class="button small" data-action="reset-password" data-id="${user.id}">Reset password</button></td></tr>`).join('')}
      </tbody></table>`;
    } catch (error) { handleError(error); }
  }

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
        state.selectedRackId = null; state.selectedSlot = null; state.timeline = []; persistWorkspaceSelection(); renderShell();
      } else if (action === 'detail-tab') {
        state.detailTab = button.dataset.tab;
        if (['history', 'timeline'].includes(state.detailTab) && state.selectedSlot) {
          const timeline = await api(`/api/history/timeline?level_id=${state.selectedSlot.levelId}&column_id=${state.selectedSlot.columnId}`);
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
          state.focusFloorId = Number(button.dataset.floor); state.selectedRackId = Number(button.dataset.rack); state.selectedSlot = null; state.timeline = []; persistWorkspaceSelection(); renderShell();
        }
      } else if (action === 'slot-select') {
        event.stopPropagation();
        state.focusFloorId = allFloors().find((floor) => floor.racks.some((rack) => rack.id === Number(button.dataset.rack)))?.id || state.focusFloorId;
        state.selectedRackId = Number(button.dataset.rack);
        state.selectedSlot = { rackId: state.selectedRackId, levelId: Number(button.dataset.level), columnId: Number(button.dataset.column) };
        state.detailTab = 'location';
        const timeline = await api(`/api/history/timeline?level_id=${button.dataset.level}&column_id=${button.dataset.column}`);
        state.timeline = timeline.events;
        persistWorkspaceSelection();
        renderShell();
      } else if (action === 'locate-box') {
        event.stopPropagation();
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
      } else if (action === 'rename') {
        const name = window.prompt('Name', button.dataset.name);
        if (name === null) return;
        const code = window.prompt('Code', button.dataset.code);
        if (code === null) return;
        await api(`/api/layout/${button.dataset.kind}/${button.dataset.id}`, json('PATCH', { name, code }));
        await refreshPage(); showToast('Location updated.');
      } else if (action === 'delete-layout') {
        if (!window.confirm('Delete this empty warehouse location?')) return;
        await api(`/api/layout/${button.dataset.kind}/${button.dataset.id}`, { method: 'DELETE' });
        await refreshPage(); showToast('Location deleted.');
      } else if (action === 'edit-box') {
        const rack = selectedRack();
        const box = rack?.boxes.find((entry) => entry.id === Number(button.dataset.box));
        if (!box) return;
        const itemName = window.prompt('Part name', box.item_name);
        if (itemName === null) return;
        const size = window.prompt('Size', box.size);
        if (size === null) return;
        const color = window.prompt('Color', box.color);
        if (color === null) return;
        const quantity = window.prompt('Quantity', String(box.quantity));
        if (quantity === null) return;
        await api(`/api/boxes/${box.id}`, json('PATCH', { item_name: itemName, size, color, quantity: Number(quantity) }));
        await refreshPage(); showToast('Box updated.');
      } else if (action === 'clear-box') {
        if (!window.confirm('Clear this box from the slot?')) return;
        await api(`/api/boxes/${button.dataset.box}`, { method: 'DELETE' });
        state.timeline = []; await refreshPage(); showToast('Box cleared.');
      } else if (action === 'load-timeline') {
        const data = await api(`/api/history/timeline?level_id=${button.dataset.level}&column_id=${button.dataset.column}`);
        state.timeline = data.events; renderShell();
      } else if (action === 'history-slot-select') {
        const data = await api(`/api/history/timeline?level_id=${button.dataset.level}&column_id=${button.dataset.column}&at=${encodeURIComponent(state.historyAt)}`);
        state.historyTimeline = data.events; renderShell();
      } else if (action === 'reset-password') {
        const password = window.prompt('Enter a temporary password (at least 10 characters).');
        if (password === null) return;
        await api(`/api/auth/crew/${button.dataset.id}/reset-password`, json('POST', { password }));
        await loadCrew(); showToast('Password reset. The user must change it at sign-in.');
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
      }
      renderShell();
      return;
    }
    try {
      await api(`/api/auth/crew/${select.dataset.id}/role`, json('PATCH', { role: select.value }));
      showToast('Role updated.');
    } catch (error) { handleError(error); }
  });
  app.addEventListener('submit', async (event) => {
    const form = event.target.closest('form[data-form], #history-form');
    if (!form) return;
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form).entries());
    try {
      if (form.id === 'history-form') {
        state.historyFloorId = Number(values.floor_id); state.historyAt = values.at;
        await loadHistory();
        return;
      }
      const type = form.dataset.form;
      if (type === 'add-building') await api('/api/layout/buildings', json('POST', values));
      if (type === 'add-floor') await api(`/api/layout/buildings/${form.dataset.building}/floors`, json('POST', values));
      if (type === 'add-rack') await api(`/api/layout/floors/${form.dataset.floor}/racks`, json('POST', values));
      if (type === 'add-box') await api('/api/boxes', json('POST', {
        slot_level_id: Number(values.level_id), slot_column_id: Number(values.column_id),
        item_name: values.item_name, size: values.size, color: values.color, quantity: Number(values.quantity)
      }));
      if (type === 'add-box') state.pendingBox = null;
      if (type === 'add-user') {
        await api('/api/auth/crew', json('POST', values));
        form.reset(); await loadCrew(); showToast('Account created. The user will change their password at first sign-in.');
        return;
      }
      await refreshPage();
      showToast(type === 'add-box' ? 'Box added.' : 'Warehouse location added.');
    } catch (error) { handleError(error); }
  });
  app.addEventListener('input', (event) => {
    if (event.target.id !== 'part-search') return;
    state.query = event.target.value;
    window.clearTimeout(state.searchTimer);
    if (state.query.trim().length < 2) {
      state.results = []; closeSuggestions(); renderShell(); return;
    }
    state.searchTimer = window.setTimeout(() => search(state.query, true), 120);
  });
  app.addEventListener('keydown', async (event) => {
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
    } else if (event.key === 'Enter' && event.target.matches('.rack-card, [data-action="slot-select"]')) {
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
    renderShell();
  }
  function selectedRack() {
    return allFloors().flatMap((floor) => floor.racks).find((rack) => rack.id === state.selectedRackId);
  }
  async function search(query, autocomplete) {
    try {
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
