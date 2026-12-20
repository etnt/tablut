(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const FILES = 'abcdefghi';
  const EMPTY = 0, ATTACKER = 1, DEFENDER = 2, KING = 3;
  const ATTACKERS = 1, DEFENDERS = 2;
  const ONGOING = 0, ATTACKERS_WIN = 1, DEFENDERS_WIN = 2, DRAW = 3;
  const NO_MOVE = 4294967295;
  const CENTER = 40;
  const DIRECTIONS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const LEVEL_NAMES = { 1: 'Novice', 2: 'Tactician', 3: 'Jarl' };
  const LEVEL_NODES = { 1: 8000, 2: 30000, 3: 90000 };
  const MASTER_VOLUME = 0.45;

  let engine = null;
  let wasmBytes = null;
  let worker = null;
  let workerReady = false;
  let workerFailed = false;
  let aiRequest = 0;
  let gameId = 0;
  let pendingAI = null;
  let audioContext = null;
  let masterGain = null;
  let toastTimer = null;
  let lastFocus = null;

  let board = Array(81).fill(EMPTY);
  let currentMoves = [];
  let turn = ATTACKERS;
  let status = ONGOING;
  let lastMove = NO_MOVE;
  let ply = 0;
  let humanSide = DEFENDERS;
  let aiSide = ATTACKERS;
  let difficulty = 2;
  let selected = null;
  let focusIndex = CENTER;
  let flipped = false;
  let started = false;
  let busy = false;
  let gameOver = false;
  let moveHistory = [];
  let totalCaptures = 0;
  let soundOn = readPreference('tablut-sound', 'true') !== 'false';

  function readPreference(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; }
  }

  function writePreference(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (_) { /* file:// privacy mode */ }
  }

  function other(side) { return side === ATTACKERS ? DEFENDERS : ATTACKERS; }
  function sideOf(piece) {
    if (piece === ATTACKER) return ATTACKERS;
    if (piece === DEFENDER || piece === KING) return DEFENDERS;
    return 0;
  }
  function pack(from, to) { return (from << 7) | to; }
  function fromOf(move) { return (move >>> 7) & 127; }
  function toOf(move) { return move & 127; }
  function rowOf(square) { return Math.floor(square / 9); }
  function colOf(square) { return square % 9; }
  function coordinate(square) { return FILES[colOf(square)] + (9 - rowOf(square)); }
  function isCorner(square) { return square === 0 || square === 8 || square === 72 || square === 80; }
  function isEdge(square) { return rowOf(square) === 0 || rowOf(square) === 8 || colOf(square) === 0 || colOf(square) === 8; }
  function step(square, direction) {
    const row = rowOf(square) + direction[0];
    const col = colOf(square) + direction[1];
    return row >= 0 && row < 9 && col >= 0 && col < 9 ? row * 9 + col : -1;
  }
  function sideName(side) { return side === ATTACKERS ? 'Attackers' : 'Defenders'; }
  function pieceName(piece) {
    return piece === ATTACKER ? 'Attacker' : piece === DEFENDER ? 'Defender' : piece === KING ? 'King' : 'Empty';
  }

  function pieceSvg(piece) {
    if (piece === ATTACKER) {
      return `<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="19" fill="currentColor" stroke="#71878a" stroke-width="1.4"/><circle cx="24" cy="24" r="14.5" fill="none" stroke="#60777b" stroke-width="1"/><path d="M24 10v28M10 24h28" stroke="#819697" stroke-width="1" opacity=".55"/><path d="m24 13 8 11-8 11-8-11 8-11Z" fill="#1b3037" stroke="#8a9c9b" stroke-width="1.2"/><circle cx="24" cy="24" r="2.2" fill="#b4b9a9"/></svg>`;
    }
    if (piece === DEFENDER) {
      return `<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="19" fill="currentColor" stroke="#fff8e8" stroke-width="1.5"/><circle cx="24" cy="24" r="14.5" fill="#d9cdb4" stroke="#b4a487" stroke-width="1"/><path d="M24 12v24M15 19l9 5 9-5M15 29l9-5 9 5" fill="none" stroke="#8b7758" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="24" cy="24" r="2" fill="#f7efdc"/></svg>`;
    }
    return `<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="25" r="19" fill="#a87935" stroke="#f0d28a" stroke-width="1.6"/><circle cx="24" cy="25" r="14.5" fill="#c69a4d" stroke="#80602f" stroke-width="1"/><path d="m13 20 6 4 5-10 5 10 6-4-3 13H16l-3-13Z" fill="#f3d98f" stroke="#6e4d25" stroke-width="1.3" stroke-linejoin="round"/><path d="M17 36h14" stroke="#f7dfa0" stroke-width="2" stroke-linecap="round"/><circle cx="24" cy="25" r="2" fill="#fff0b5"/></svg>`;
  }

  function decodeWasm() {
    const encoded = $('wasm-data').textContent.replace(/\s+/g, '');
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function boardView() {
    return new Uint8Array(engine.memory.buffer, engine.board_ptr(), 81);
  }

  function syncFromEngine() {
    board = Array.from(boardView());
    turn = engine.get_turn();
    status = engine.get_status();
    lastMove = engine.get_last_move();
    ply = engine.get_ply();
    const count = engine.gen_moves();
    currentMoves = Array.from(new Uint32Array(engine.memory.buffer, engine.moves_ptr(), count));
  }

  function capturedSquares() {
    const count = engine.get_capture_count();
    if (!count) return [];
    return Array.from(new Uint32Array(engine.memory.buffer, engine.captures_ptr(), count));
  }

  function displayIndices() {
    const indices = Array.from({ length: 81 }, (_, i) => i);
    return flipped ? indices.reverse() : indices;
  }

  function isLegalDestination(from, to) {
    return currentMoves.some((move) => fromOf(move) === from && toOf(move) === to);
  }

  function wouldCapture(from, to) {
    const piece = board[from];
    const side = sideOf(piece);
    if (!side || board[to] !== EMPTY) return false;
    for (const direction of DIRECTIONS) {
      const adjacent = step(to, direction);
      if (adjacent < 0) continue;
      const target = board[adjacent];
      if (target === EMPTY || target === KING || sideOf(target) === side) continue;
      const beyond = step(adjacent, direction);
      if (beyond < 0) continue;
      const beyondPiece = beyond === from ? EMPTY : board[beyond];
      const friendly = sideOf(beyondPiece) === side;
      const hostile = beyondPiece === EMPTY && (beyond === CENTER || isCorner(beyond));
      if (friendly || hostile) return true;
    }
    return false;
  }

  function squareLabel(index, legal) {
    const piece = board[index];
    const special = index === CENTER ? ', throne' : isCorner(index) ? ', corner' : '';
    let label = `${coordinate(index)}${special}: ${pieceName(piece)}`;
    if (legal) label += wouldCapture(selected, index) ? ', legal capture move' : ', legal destination';
    if (selected === index) label += ', selected';
    return label;
  }

  function renderBoard() {
    const boardElement = $('board');
    const focused = document.activeElement && document.activeElement.classList.contains('square')
      ? Number(document.activeElement.dataset.index) : null;
    const indices = displayIndices();
    const humanTurn = started && !busy && !gameOver && turn === humanSide && status === ONGOING;
    const cells = indices.map((index, display) => {
      const piece = board[index];
      const pieceClass = piece === ATTACKER ? 'attacker' : piece === DEFENDER ? 'defender' : piece === KING ? 'king' : '';
      const legal = humanTurn && selected !== null && isLegalDestination(selected, index);
      const classes = ['square', (rowOf(index) + colOf(index)) % 2 ? 'dark' : 'light'];
      if (index === CENTER) classes.push('throne');
      if (isCorner(index)) classes.push('corner');
      if (selected === index) classes.push('selected');
      if (lastMove !== NO_MOVE && fromOf(lastMove) === index) classes.push('last-from');
      if (lastMove !== NO_MOVE && toOf(lastMove) === index) classes.push('last-to');
      if (legal) classes.push('legal');
      if (legal && wouldCapture(selected, index)) classes.push('capture-target');
      if (piece === KING && kingInDanger()) classes.push('king-danger');
      const tabIndex = index === focusIndex ? 0 : -1;
      return `<button type="button" class="${classes.join(' ')}" role="gridcell" data-index="${index}" data-display="${display}" aria-rowindex="${rowOf(index) + 1}" aria-colindex="${colOf(index) + 1}" aria-label="${squareLabel(index, legal)}" aria-selected="${selected === index}" aria-disabled="${!humanTurn}" tabindex="${tabIndex}">${piece ? `<span class="piece ${pieceClass}">${pieceSvg(piece)}</span>` : ''}${legal ? '<span class="legal-marker" aria-hidden="true"></span>' : ''}</button>`;
    });
    boardElement.innerHTML = Array.from({ length: 9 }, (_, row) => {
      const rowIndex = rowOf(indices[row * 9]) + 1;
      return `<div class="board-row" role="row" aria-rowindex="${rowIndex}">${cells.slice(row * 9, row * 9 + 9).join('')}</div>`;
    }).join('');
    if (focused !== null) {
      const nextFocus = boardElement.querySelector(`[data-index="${focused}"]`);
      if (nextFocus) nextFocus.focus({ preventScroll: true });
    }
  }

  function kingInDanger() {
    const king = board.indexOf(KING);
    if (king < 0) return false;
    const attackers = DIRECTIONS.map((direction) => {
      const square = step(king, direction);
      return square >= 0 && board[square] === ATTACKER;
    });
    const count = attackers.filter(Boolean).length;
    // Opposite pairs are an immediate custodian trap.  Near the throne,
    // also warn when one more attacker can complete the special trap.
    if ((attackers[0] && attackers[1]) || (attackers[2] && attackers[3])) return true;
    if (king === CENTER) return count >= 3;
    const besideThrone = DIRECTIONS.some((direction) => step(king, direction) === CENTER);
    return besideThrone && count >= 2;
  }

  function renderCoordinates() {
    const top = flipped ? [...FILES].reverse() : [...FILES];
    const ranks = flipped ? [1,2,3,4,5,6,7,8,9] : [9,8,7,6,5,4,3,2,1];
    $('coord-top').innerHTML = top.map((file) => `<span>${file}</span>`).join('');
    $('coord-bottom').innerHTML = top.map((file) => `<span>${file}</span>`).join('');
    $('coord-left').innerHTML = ranks.map((rank) => `<span>${rank}</span>`).join('');
  }

  function renderStatus() {
    const statusTitle = $('status-title');
    const statusDetail = $('status-detail');
    const phaseLabel = $('phase-label');
    const sealLabel = $('seal-label');
    const turnSeal = $('turn-seal');
    turnSeal.classList.toggle('thinking', busy);
    if (!started) {
      phaseLabel.textContent = 'THE TABLE AWAITS';
      statusTitle.textContent = 'Choose your side';
      statusDetail.textContent = 'Every saga begins with a single choice.';
      sealLabel.innerHTML = 'YOUR<br>MOVE';
      $('turn-side-label').textContent = 'ATTACKERS MOVE FIRST';
    } else if (status === ATTACKERS_WIN) {
      phaseLabel.textContent = 'THE SAGA IS WRITTEN';
      statusTitle.textContent = 'Attackers prevail';
      statusDetail.textContent = 'The king is surrounded. The table falls silent.';
      sealLabel.innerHTML = 'KING<br>TAKEN';
      $('turn-side-label').textContent = 'ATTACKERS WIN';
    } else if (status === DEFENDERS_WIN) {
      phaseLabel.textContent = 'THE SAGA IS WRITTEN';
      statusTitle.textContent = 'The king escapes';
      statusDetail.textContent = 'A path through the fjord. The defenders prevail.';
      sealLabel.innerHTML = 'KING<br>ESCAPED';
      $('turn-side-label').textContent = 'DEFENDERS WIN';
    } else if (status === DRAW) {
      phaseLabel.textContent = 'THE SAGA IS WRITTEN';
      statusTitle.textContent = 'An uneasy peace';
      statusDetail.textContent = 'Neither side yields. The table is drawn.';
      sealLabel.innerHTML = 'DRAW<br>AT LAST';
      $('turn-side-label').textContent = 'DRAW';
    } else if (busy) {
      phaseLabel.textContent = 'THE COMPUTER IS THINKING';
      statusTitle.textContent = 'Considering the saga…';
      statusDetail.textContent = 'Weighing paths, sacrifices, and the king’s safety.';
      sealLabel.innerHTML = 'COMPUTER<br>THINKS';
      $('turn-side-label').textContent = `${sideName(turn).toUpperCase()} · COMPUTER`;
    } else if (turn === humanSide) {
      phaseLabel.textContent = 'YOUR TURN';
      statusTitle.textContent = humanSide === DEFENDERS ? 'Guard the king' : 'Close the net';
      statusDetail.textContent = selected === null ? 'Select one of your pieces to reveal its path.' : 'Choose a highlighted square to complete your move.';
      sealLabel.innerHTML = 'YOUR<br>MOVE';
      $('turn-side-label').textContent = `${sideName(turn).toUpperCase()} · YOU`;
    } else {
      phaseLabel.textContent = 'COMPUTER TURN';
      statusTitle.textContent = 'The opposing hand moves';
      statusDetail.textContent = 'The computer is preparing its response.';
      sealLabel.innerHTML = 'COMPUTER<br>MOVE';
      $('turn-side-label').textContent = `${sideName(turn).toUpperCase()} · COMPUTER`;
    }
    $('ply-label').textContent = `${ply} ${ply === 1 ? 'MOVE' : 'MOVES'}`;
    $('turn-meter-fill').style.width = !started ? '0%' : busy ? '68%' : status !== ONGOING ? '100%' : turn === humanSide ? '100%' : '32%';
    $('board-hint').textContent = !started ? 'Select a piece to see its path' : busy ? 'The computer is considering its move…' : selected !== null ? 'Highlighted squares are legal destinations' : 'Select a piece to see its path';
  }

  function renderPlayers() {
    const attackers = board.filter((piece) => piece === ATTACKER).length;
    const defenders = board.filter((piece) => piece === DEFENDER || piece === KING).length;
    $('attackers-count').textContent = attackers;
    $('defenders-count').textContent = defenders;
    $('attackers-role').textContent = humanSide === ATTACKERS ? 'You' : 'Computer';
    $('defenders-role').textContent = humanSide === DEFENDERS ? 'You' : 'Computer';
    $('attackers-row').classList.toggle('active', started && status === ONGOING && turn === ATTACKERS);
    $('defenders-row').classList.toggle('active', started && status === ONGOING && turn === DEFENDERS);
    const defenderObjective = humanSide === DEFENDERS;
    $('objective-title').textContent = defenderObjective ? 'Protect the king' : 'Capture the king';
    $('objective-text').textContent = defenderObjective
      ? 'Guide your king to any corner. Keep your guards close and break the attackers’ encirclement.'
      : 'Surround the king on every side. Use your warriors to close paths and win by custodian capture.';
    $('objective-icon').textContent = defenderObjective ? '♔' : '♜';
  }

  function renderHistory() {
    const list = $('move-list');
    $('move-count').textContent = `${moveHistory.length} ${moveHistory.length === 1 ? 'MOVE' : 'MOVES'}`;
    if (!moveHistory.length) {
      list.innerHTML = '<li class="empty-history">Your moves will be written here.</li>';
      return;
    }
    list.innerHTML = moveHistory.map((entry, index) => {
      const number = Math.floor(index / 2) + 1;
      const capture = entry.captures ? `<span class="move-capture">×${entry.captures}</span>` : '';
      return `<li><span class="move-number">${number}.</span><i class="move-side-dot ${entry.side === DEFENDERS ? 'defender' : ''}"></i><span>${entry.side === ATTACKERS ? 'A' : 'D'}</span><span class="move-notation">${coordinate(entry.from)}–${coordinate(entry.to)}</span>${capture}</li>`;
    }).join('');
    list.scrollTop = list.scrollHeight;
  }

  function renderControls() {
    const hasHumanMove = moveHistory.some((entry) => entry.side === humanSide);
    $('undo-button').disabled = !started || busy || !hasHumanMove;
    $('flip-button').disabled = !started;
    document.querySelectorAll('#difficulty-control button').forEach((button) => {
      const active = Number(button.dataset.level) === difficulty;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      button.disabled = busy;
    });
    $('difficulty-name').textContent = LEVEL_NAMES[difficulty];
    $('sound-button').setAttribute('aria-pressed', String(soundOn));
    $('sound-button').setAttribute('aria-label', soundOn ? 'Mute sound' : 'Enable sound');
    $('sound-label').textContent = soundOn ? 'Sound on' : 'Sound off';
    $('sound-icon').setAttribute('href', soundOn ? '#icon-volume' : '#icon-muted');
  }

  function renderAll() {
    renderBoard();
    renderStatus();
    renderPlayers();
    renderHistory();
    renderControls();
  }

  function announce(message) {
    $('announcer').textContent = '';
    window.setTimeout(() => { $('announcer').textContent = message; }, 20);
  }

  function showToast(message) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('visible'), 2600);
  }

  function selectSide(side) {
    humanSide = side === ATTACKERS ? ATTACKERS : DEFENDERS;
    aiSide = other(humanSide);
    document.querySelectorAll('.side-option').forEach((button) => {
      const active = Number(button.dataset.side) === humanSide;
      button.classList.toggle('selected', active);
      button.setAttribute('aria-pressed', String(active));
    });
    renderPlayers();
  }

  function setDifficulty(level) {
    difficulty = [1, 2, 3].includes(Number(level)) ? Number(level) : 2;
    writePreference('tablut-difficulty', difficulty);
    document.querySelectorAll('#difficulty-control button, #start-difficulty button').forEach((button) => {
      const active = Number(button.dataset.level) === difficulty;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    $('difficulty-name').textContent = LEVEL_NAMES[difficulty];
  }

  function showModal(id) {
    const modal = $(id);
    lastFocus = document.activeElement;
    modal.hidden = false;
    requestAnimationFrame(() => modal.classList.add('visible'));
    setTimeout(() => {
      const target = modal.querySelector('button:not(:disabled)');
      if (target) target.focus({ preventScroll: true });
    }, 60);
  }

  function hideModal(id) {
    const modal = $(id);
    modal.classList.remove('visible');
    modal.hidden = true;
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
  }

  function cancelAI() {
    gameId++;
    aiRequest++;
    pendingAI = null;
    busy = false;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = null;
    }
    workerReady = false;
    workerFailed = false;
  }

  function startGame() {
    if (!engine) return;
    cancelAI();
    if (!worker) setupWorker(wasmBytes);
    ensureAudio();
    playSound('start', 4);
    gameOver = false;
    started = true;
    selected = null;
    moveHistory = [];
    totalCaptures = 0;
    focusIndex = humanSide === DEFENDERS ? CENTER : 3;
    engine.reset();
    syncFromEngine();
    hideModal('start-modal');
    hideModal('gameover-modal');
    renderAll();
    showToast(`You command the ${sideName(humanSide).toLowerCase()}. ${humanSide === ATTACKERS ? 'You move first.' : 'The computer moves first.'}`);
    announce(`Game started. You are ${sideName(humanSide)}. ${turn === humanSide ? 'Your turn.' : 'Computer turn.'}`);
    maybeAI();
  }

  function newGame() {
    cancelAI();
    started = false;
    gameOver = false;
    selected = null;
    hideModal('gameover-modal');
    showModal('start-modal');
    renderAll();
  }

  function commitMove(move, byComputer = false) {
    if (!engine || status !== ONGOING) return false;
    const from = fromOf(move);
    const to = toOf(move);
    const movingPiece = board[from];
    const movingSide = sideOf(movingPiece);
    const result = engine.apply_move(move);
    if (result === 255) {
      busy = false;
      pendingAI = null;
      playSound('invalid', colOf(to));
      showToast('That move is not legal on this table.');
      renderAll();
      return false;
    }
    const captures = capturedSquares();
    syncFromEngine();
    moveHistory.push({ side: movingSide, from, to, captures: captures.length, piece: movingPiece });
    totalCaptures += captures.length;
    selected = null;
    busy = false;
    focusIndex = to;
    renderAll();
    if (captures.length) playSound('capture', colOf(to));
    else playSound('move', colOf(to));
    const captureText = captures.length ? ` ${captures.length} ${captures.length === 1 ? 'piece' : 'pieces'} captured.` : '';
    announce(`${byComputer ? 'Computer' : 'You'} moved ${coordinate(from)} to ${coordinate(to)}.${captureText} ${status === ONGOING ? (turn === humanSide ? 'Your turn.' : 'Computer turn.') : ''}`);
    if (status !== ONGOING) endGame();
    else maybeAI();
    return true;
  }

  function isCurrentAI(pending) {
    return pending && pendingAI === pending && busy && started && !gameOver && status === ONGOING && turn === aiSide
      && pending.request === aiRequest && pending.thisGame === gameId;
  }

  function runMainAI(pending, allowRetry) {
    // The same Rust export is a safe main-thread fallback while the worker is
    // starting, or on browsers that disallow blob workers on file://.
    setTimeout(() => {
      if (!isCurrentAI(pending) || !engine) return;
      let move = -1;
      try { move = engine.choose_move(pending.level, pending.nodes); } catch (_) { /* handled below */ }
      finishAI(pending, move, allowRetry);
    }, 30);
  }

  function finishAI(pending, move, allowRetry) {
    if (!isCurrentAI(pending)) return;
    const delay = Math.max(0, 220 - (performance.now() - pending.startedAt));
    setTimeout(() => {
      if (!isCurrentAI(pending)) return;
      syncFromEngine();
      if (move >= 0 && currentMoves.includes(move)) {
        pendingAI = null;
        commitMove(move, true);
        return;
      }
      if (allowRetry) {
        showToast('Retrying the computer move…');
        runMainAI(pending, false);
        return;
      }
      // Never strand the human on a computer turn because of a bad worker
      // response.  The rules engine's own legal move is a safe last resort.
      pendingAI = null;
      if (turn === aiSide && currentMoves.length) {
        showToast('The computer played a legal fallback move.');
        commitMove(currentMoves[0], true);
      } else {
        busy = false;
        renderAll();
        showToast('The computer could not find a move. You may undo or start a new game.');
      }
    }, delay);
  }

  function maybeAI() {
    if (!started || gameOver || busy || status !== ONGOING || turn !== aiSide || !engine) return;
    busy = true;
    selected = null;
    renderAll();
    const pending = {
      request: ++aiRequest,
      thisGame: gameId,
      level: difficulty,
      nodes: LEVEL_NODES[difficulty],
      startedAt: performance.now(),
    };
    pendingAI = pending;
    if (worker && workerReady && !workerFailed) {
      worker.postMessage({
        type: 'search', id: pending.request, gameId: pending.thisGame,
        board: Array.from(board), turn, level: pending.level, nodes: pending.nodes,
      });
    } else {
      runMainAI(pending, true);
    }
  }

  function handleWorkerFailure() {
    workerFailed = true;
    workerReady = false;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = null;
    }
    const pending = pendingAI;
    if (isCurrentAI(pending)) runMainAI(pending, false);
    else if (busy) { busy = false; renderAll(); }
  }

  function handleWorkerMessage(event) {
    const message = event.data;
    if (message.type === 'ready') {
      workerReady = true;
      return;
    }
    if (message.type === 'error') {
      handleWorkerFailure();
      return;
    }
    if (message.type !== 'move' || !isCurrentAI(pendingAI)) return;
    if (message.id !== pendingAI.request || message.gameId !== pendingAI.thisGame) return;
    finishAI(pendingAI, message.move, true);
  }

  function workerMain() {
    let exports = null;
    self.onmessage = async (event) => {
      const message = event.data;
      if (message.type === 'init') {
        try {
          const result = await WebAssembly.instantiate(message.wasm, {});
          exports = result.instance.exports;
          self.postMessage({ type: 'ready' });
        } catch (error) {
          self.postMessage({ type: 'error', message: String(error) });
        }
        return;
      }
      if (message.type === 'search' && exports) {
        try {
          const input = new Uint8Array(exports.memory.buffer, exports.load_ptr(), 81);
          input.set(message.board);
          exports.load_position(message.turn);
          const move = exports.choose_move(message.level, message.nodes);
          self.postMessage({ type: 'move', id: message.id, gameId: message.gameId, move });
        } catch (error) {
          self.postMessage({ type: 'error', message: String(error) });
        }
      }
    };
  }

  function setupWorker(bytes) {
    let activeWorker = null;
    try {
      const source = `(${workerMain.toString()})()`;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      activeWorker = new Worker(url);
      worker = activeWorker;
      activeWorker.onmessage = (event) => {
        if (worker === activeWorker) handleWorkerMessage(event);
      };
      activeWorker.onerror = () => {
        if (worker === activeWorker) handleWorkerFailure();
      };
      activeWorker.postMessage({ type: 'init', wasm: bytes.slice().buffer });
    } catch (_) {
      if (activeWorker) activeWorker.terminate();
      worker = null;
      workerFailed = true;
      workerReady = false;
    }
  }

  function endGame() {
    gameOver = true;
    aiRequest++;
    busy = false;
    pendingAI = null;
    renderAll();
    const humanWon = (status === ATTACKERS_WIN && humanSide === ATTACKERS) || (status === DEFENDERS_WIN && humanSide === DEFENDERS);
    const drawn = status === DRAW;
    $('gameover-eyebrow').textContent = drawn ? 'THE TABLE IS STILL' : humanWon ? 'YOUR SAGA TRIUMPHS' : 'THE SAGA IS WRITTEN';
    $('gameover-title').textContent = drawn ? 'An uneasy peace' : status === DEFENDERS_WIN ? 'The king escapes' : 'The king is taken';
    $('gameover-detail').textContent = drawn ? 'Neither side can claim the table. Well played.' : humanWon ? `The ${sideName(humanSide).toLowerCase()} have won the day. A fine telling.` : `The ${sideName(aiSide).toLowerCase()} prevail this time. The table offers another chance.`;
    $('gameover-rune').textContent = drawn ? 'ᛝ' : status === DEFENDERS_WIN ? 'ᛟ' : 'ᚦ';
    $('final-moves').textContent = ply;
    $('final-captures').textContent = totalCaptures;
    $('final-side').textContent = humanSide === ATTACKERS ? 'A' : 'D';
    playSound(humanWon ? 'win' : drawn ? 'draw' : 'lose', 4);
    announce(`${$('gameover-title').textContent}. ${$('gameover-detail').textContent}`);
    setTimeout(() => { if (gameOver) showModal('gameover-modal'); }, 380);
  }

  function undo() {
    if (!started || busy || !engine) return;
    let steps = 0;
    const last = moveHistory[moveHistory.length - 1];
    const previous = moveHistory[moveHistory.length - 2];
    if (last && last.side === aiSide && previous && previous.side === humanSide) steps = 2;
    else if (last && last.side === humanSide) steps = 1;
    if (!steps) return;
    gameId++;
    aiRequest++;
    pendingAI = null;
    for (let i = 0; i < steps; i++) {
      if (engine.undo() === 255) break;
      const removed = moveHistory.pop();
      if (removed) totalCaptures -= removed.captures;
    }
    gameOver = false;
    selected = null;
    hideModal('gameover-modal');
    syncFromEngine();
    renderAll();
    playSound('undo', 4);
    showToast('The last turn has been unwritten.');
    announce('Move undone. Your turn.');
    maybeAI();
  }

  function handleSquare(index) {
    if (!started || busy || gameOver || status !== ONGOING || turn !== humanSide) return;
    ensureAudio();
    if (selected !== null) {
      const move = pack(selected, index);
      if (currentMoves.includes(move)) {
        commitMove(move);
        return;
      }
    }
    if (sideOf(board[index]) === humanSide) {
      selected = selected === index ? null : index;
      focusIndex = index;
      playSound('select', colOf(index));
      renderBoard();
      renderStatus();
    } else {
      selected = null;
      playSound('invalid', colOf(index));
      renderBoard();
      renderStatus();
    }
  }

  function ensureAudio() {
    if (!soundOn) return null;
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    if (!audioContext) {
      audioContext = new AudioCtor();
      masterGain = audioContext.createGain();
      masterGain.gain.value = MASTER_VOLUME;
      masterGain.connect(audioContext.destination);
    }
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    return audioContext;
  }

  function audioPan(context, column) {
    if (!context.createStereoPanner) return null;
    const panner = context.createStereoPanner();
    panner.pan.value = Math.max(-0.35, Math.min(0.35, (column - 4) * 0.07));
    panner.connect(masterGain);
    return panner;
  }

  function tone(context, frequency, endFrequency, duration, volume, type, column, delay = 0) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const pan = audioPan(context, column);
    const start = context.currentTime + delay;
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, start);
    oscillator.frequency.exponentialRampToValueAtTime(Math.max(20, endFrequency), start + duration);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    oscillator.connect(gain);
    if (pan) gain.connect(pan); else gain.connect(masterGain);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.02);
  }

  function noise(context, duration, volume, column) {
    const length = Math.max(1, Math.floor(context.sampleRate * duration));
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length);
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const gain = context.createGain();
    const pan = audioPan(context, column);
    source.buffer = buffer;
    filter.type = 'lowpass';
    filter.frequency.value = 650;
    gain.gain.value = volume;
    source.connect(filter); filter.connect(gain);
    if (pan) gain.connect(pan); else gain.connect(masterGain);
    source.start();
  }

  function playSound(kind, column = 4) {
    if (!soundOn) return;
    const context = ensureAudio();
    if (!context) return;
    const schedule = () => {
      // A browser may create the context in a suspended state even inside a
      // click handler.  Schedule only after its resume promise has resolved.
      if (!soundOn || context.state !== 'running') return;
      const variation = 0.97 + Math.random() * 0.06;
      if (kind === 'start') {
        tone(context, 220, 330, 0.16, 0.08, 'sine', column);
        tone(context, 330, 440, 0.2, 0.065, 'sine', column, 0.09);
      } else if (kind === 'select') tone(context, 410 * variation, 360, 0.07, 0.06, 'sine', column);
      else if (kind === 'move') { tone(context, 175 * variation, 92, 0.13, 0.16, 'triangle', column); noise(context, 0.055, 0.035, column); }
      else if (kind === 'capture') { tone(context, 105 * variation, 42, 0.24, 0.28, 'sine', column); noise(context, 0.15, 0.09, column); }
      else if (kind === 'invalid') tone(context, 145, 125, 0.07, 0.055, 'square', column);
      else if (kind === 'undo') { tone(context, 260, 390, 0.13, 0.09, 'sine', column); }
      else if (kind === 'win') [392, 494, 587].forEach((note, i) => tone(context, note, note * 1.01, 0.3, 0.12, 'sine', column, i * 0.12));
      else if (kind === 'lose') [220, 196, 147].forEach((note, i) => tone(context, note, note * 0.98, 0.32, 0.11, 'triangle', column, i * 0.13));
      else if (kind === 'draw') { tone(context, 294, 294, 0.25, 0.09, 'sine', column); tone(context, 349, 349, 0.28, 0.08, 'sine', column, 0.12); }
    };
    if (context.state === 'running') schedule();
    else context.resume().then(schedule).catch(() => {});
  }

  function toggleSound() {
    soundOn = !soundOn;
    writePreference('tablut-sound', soundOn);
    if (masterGain && audioContext) {
      masterGain.gain.setTargetAtTime(soundOn ? MASTER_VOLUME : 0, audioContext.currentTime, 0.015);
    }
    if (soundOn) { ensureAudio(); playSound('select', 4); }
    renderControls();
    showToast(soundOn ? 'Sound on · subtle table effects' : 'Sound off');
  }

  function openRules() { showModal('rules-modal'); }

  function bindEvents() {
    document.addEventListener('pointerdown', () => {
      if (soundOn) ensureAudio();
    }, { passive: true });
    $('board').addEventListener('click', (event) => {
      const square = event.target.closest('.square');
      if (square) handleSquare(Number(square.dataset.index));
    });
    $('board').addEventListener('keydown', (event) => {
      const square = event.target.closest('.square');
      if (!square) return;
      const display = Number(square.dataset.display);
      let next = null;
      if (event.key === 'ArrowRight') next = display % 9 === 8 ? display - 8 : display + 1;
      if (event.key === 'ArrowLeft') next = display % 9 === 0 ? display + 8 : display - 1;
      if (event.key === 'ArrowDown') next = display >= 72 ? display - 72 : display + 9;
      if (event.key === 'ArrowUp') next = display < 9 ? display + 72 : display - 9;
      if (next !== null) {
        event.preventDefault();
        const target = $('board').querySelector(`[data-display="${next}"]`);
        if (target) {
          $('board').querySelectorAll('.square').forEach((cell) => cell.tabIndex = -1);
          target.tabIndex = 0;
          focusIndex = Number(target.dataset.index);
          target.focus();
        }
      } else if (event.key === 'Escape') {
        selected = null;
        renderBoard(); renderStatus();
      }
    });
    document.querySelectorAll('.side-option').forEach((button) => button.addEventListener('click', () => { ensureAudio(); selectSide(Number(button.dataset.side)); playSound('select', 4); }));
    document.querySelectorAll('#difficulty-control button, #start-difficulty button').forEach((button) => button.addEventListener('click', () => setDifficulty(button.dataset.level)));
    $('start-button').addEventListener('click', startGame);
    $('new-game-button').addEventListener('click', newGame);
    $('brand-button').addEventListener('click', newGame);
    $('undo-button').addEventListener('click', undo);
    $('flip-button').addEventListener('click', () => { flipped = !flipped; renderCoordinates(); renderBoard(); playSound('select', 4); });
    $('sound-button').addEventListener('click', toggleSound);
    $('rules-button').addEventListener('click', openRules);
    $('play-again-button').addEventListener('click', startGame);
    $('change-side-button').addEventListener('click', newGame);
    document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => hideModal(button.dataset.close)));
    document.addEventListener('keydown', (event) => {
      const visibleModals = document.querySelectorAll('.modal-backdrop.visible:not([hidden])');
      const visibleModal = visibleModals[visibleModals.length - 1];
      if (visibleModal && event.key === 'Tab') {
        const focusable = [...visibleModal.querySelectorAll('button:not(:disabled), [href], [tabindex="0"]')];
        if (focusable.length) {
          const first = focusable[0], last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }
      if (event.key === 'Escape') {
        if (!$('rules-modal').hidden) hideModal('rules-modal');
        else if (selected !== null) { selected = null; renderBoard(); renderStatus(); }
      }
      if (visibleModal || /INPUT|SELECT|TEXTAREA/.test(event.target.tagName)) return;
      if (event.key.toLowerCase() === 'm') toggleSound();
      if (event.key.toLowerCase() === 'u') undo();
      if (event.key.toLowerCase() === 'n') newGame();
      if (event.key.toLowerCase() === 'f' && started) { flipped = !flipped; renderCoordinates(); renderBoard(); }
      if (event.key === '?') openRules();
    });
    document.addEventListener('visibilitychange', () => {
      if (!audioContext) return;
      if (document.hidden) audioContext.suspend().catch(() => {});
      else if (soundOn) audioContext.resume().catch(() => {});
    });
  }

  async function init() {
    bindEvents();
    renderCoordinates();
    selectSide(humanSide);
    setDifficulty(Number(readPreference('tablut-difficulty', '2')));
    renderAll();
    try {
      wasmBytes = decodeWasm();
      const result = await WebAssembly.instantiate(wasmBytes, {});
      engine = result.instance.exports;
      engine.reset();
      syncFromEngine();
      setupWorker(wasmBytes);
      $('start-button').disabled = false;
      $('start-button-label').textContent = 'Begin the saga';
      renderAll();
      setTimeout(() => { const selectedSide = document.querySelector('.side-option.selected'); if (selectedSide) selectedSide.focus({ preventScroll: true }); }, 100);
    } catch (error) {
      console.error('Tablut engine initialization failed:', error);
      $('start-button-label').textContent = 'Engine unavailable';
      $('start-modal').querySelector('.modal-intro').textContent = 'The WebAssembly engine could not start. Please use a current browser with WebAssembly enabled.';
      showToast('Unable to start the Rust engine.');
    }
  }

  init();
})();
