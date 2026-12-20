#![allow(static_mut_refs)]

//! Dependency-free Tablut rules and a small alpha-beta search engine.
//!
//! The board is row-major, from the top-left square.  The exported C ABI is
//! intentionally tiny so the same file can be embedded in an HTML document
//! without wasm-bindgen or any JavaScript glue.

use std::cmp::Reverse;

pub const EMPTY: u8 = 0;
pub const ATTACKER: u8 = 1;
pub const DEFENDER: u8 = 2;
pub const KING: u8 = 3;

pub const ATTACKERS: u8 = 1;
pub const DEFENDERS: u8 = 2;

pub const ONGOING: u8 = 0;
pub const ATTACKERS_WIN: u8 = 1;
pub const DEFENDERS_WIN: u8 = 2;
pub const DRAW: u8 = 3;
pub const INVALID: u8 = 255;

pub const CENTER: usize = 40;
pub const NO_MOVE: u32 = u32::MAX;
const MAX_MOVES: usize = 2048;
const MAX_HISTORY: usize = 256;
const MAX_PLY: u16 = 240;
const WIN_SCORE: i32 = 1_000_000;
const INF: i32 = 2_000_000;

const DIRECTIONS: [(i32, i32); 4] = [(-1, 0), (1, 0), (0, -1), (0, 1)];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Position {
    pub board: [u8; 81],
    pub turn: u8,
    pub status: u8,
    pub last_move: u32,
    pub ply: u16,
}

impl Position {
    pub const fn empty() -> Self {
        Self {
            board: [EMPTY; 81],
            turn: ATTACKERS,
            status: ONGOING,
            last_move: NO_MOVE,
            ply: 0,
        }
    }
}

#[derive(Clone, Copy)]
struct PlayResult {
    position: Position,
    captures: [usize; 4],
    capture_count: usize,
}

struct SearchBudget {
    nodes: u32,
    limit: u32,
    aborted: bool,
}

static mut STATE: Position = Position::empty();
static mut HISTORY: [Position; MAX_HISTORY] = [Position::empty(); MAX_HISTORY];
static mut HISTORY_LEN: usize = 0;
static mut LOAD_BOARD: [u8; 81] = [EMPTY; 81];
static mut MOVE_BUFFER: [u32; MAX_MOVES] = [0; MAX_MOVES];
static mut CAPTURE_BUFFER: [u32; 4] = [0; 4];
static mut CAPTURE_COUNT: usize = 0;

#[inline]
pub const fn pack_move(from: usize, to: usize) -> u32 {
    ((from as u32) << 7) | (to as u32)
}

#[inline]
pub const fn move_from(mv: u32) -> usize {
    ((mv >> 7) & 127) as usize
}

#[inline]
pub const fn move_to(mv: u32) -> usize {
    (mv & 127) as usize
}

#[inline]
pub const fn other(side: u8) -> u8 {
    if side == ATTACKERS {
        DEFENDERS
    } else {
        ATTACKERS
    }
}

#[inline]
pub const fn side_of(piece: u8) -> u8 {
    match piece {
        ATTACKER => ATTACKERS,
        DEFENDER | KING => DEFENDERS,
        _ => 0,
    }
}

#[inline]
pub const fn is_corner(square: usize) -> bool {
    square == 0 || square == 8 || square == 72 || square == 80
}

#[inline]
pub const fn is_edge(square: usize) -> bool {
    square < 9 || square >= 72 || square.is_multiple_of(9) || square % 9 == 8
}

#[inline]
fn coordinates(square: usize) -> (i32, i32) {
    ((square / 9) as i32, (square % 9) as i32)
}

#[inline]
fn step(square: usize, direction: (i32, i32)) -> Option<usize> {
    let (row, col) = coordinates(square);
    let row = row + direction.0;
    let col = col + direction.1;
    if (0..9).contains(&row) && (0..9).contains(&col) {
        Some((row * 9 + col) as usize)
    } else {
        None
    }
}

#[inline]
fn can_land(piece: u8, square: usize) -> bool {
    // This is the corner-escape variant described in BACKGROUND.md.  Special
    // squares may be crossed, but only the king may finish a move on them.
    piece == KING || (square != CENTER && !is_corner(square))
}

pub fn initial_position() -> Position {
    let mut position = Position::empty();
    // Linnaeus' 9x9 Tablut arrangement, expressed as (row, column) pairs.
    // Row zero is rank 9; the four attacker camps contain four pieces each.
    for (row, col) in [
        (0, 3),
        (0, 4),
        (0, 5),
        (1, 4),
        (3, 0),
        (4, 0),
        (4, 1),
        (5, 0),
        (3, 8),
        (4, 8),
        (4, 7),
        (5, 8),
        (7, 4),
        (8, 3),
        (8, 4),
        (8, 5),
    ] {
        position.board[row * 9 + col] = ATTACKER;
    }
    for (row, col) in [
        (2, 4),
        (3, 4),
        (5, 4),
        (6, 4),
        (4, 2),
        (4, 3),
        (4, 5),
        (4, 6),
    ] {
        position.board[row * 9 + col] = DEFENDER;
    }
    position.board[CENTER] = KING;
    position
}

pub fn generate_moves(position: &Position) -> Vec<u32> {
    let mut moves = Vec::with_capacity(128);
    if position.status != ONGOING {
        return moves;
    }
    for from in 0..81 {
        let piece = position.board[from];
        if side_of(piece) != position.turn {
            continue;
        }
        for direction in DIRECTIONS {
            let mut cursor = Some(from);
            while let Some(current) = cursor {
                cursor = step(current, direction);
                let Some(to) = cursor else { break };
                if position.board[to] != EMPTY {
                    break;
                }
                if can_land(piece, to) {
                    moves.push(pack_move(from, to));
                }
            }
        }
    }
    moves
}

#[inline]
fn hostile_empty_square(position: &Position, square: usize) -> bool {
    position.board[square] == EMPTY && (square == CENTER || is_corner(square))
}

fn capture_soldiers(
    position: &mut Position,
    destination: usize,
    side: u8,
    captures: &mut [usize; 4],
) -> usize {
    let mut count = 0;
    for direction in DIRECTIONS {
        let Some(adjacent) = step(destination, direction) else {
            continue;
        };
        let adjacent_piece = position.board[adjacent];
        if adjacent_piece == EMPTY || adjacent_piece == KING || side_of(adjacent_piece) == side {
            continue;
        }
        let Some(beyond) = step(adjacent, direction) else {
            continue;
        };
        let beyond_piece = position.board[beyond];
        let friendly = side_of(beyond_piece) == side;
        if friendly || hostile_empty_square(position, beyond) {
            captures[count] = adjacent;
            count += 1;
        }
    }
    for &square in captures.iter().take(count) {
        position.board[square] = EMPTY;
    }
    count
}

fn king_is_captured(position: &Position, destination: Option<usize>) -> bool {
    let Some(king) = position.board.iter().position(|&piece| piece == KING) else {
        return false;
    };
    let mut neighbors = [0; 4];
    let mut neighbor_count = 0;
    for direction in DIRECTIONS {
        if let Some(square) = step(king, direction) {
            neighbors[neighbor_count] = square;
            neighbor_count += 1;
        }
    }
    let neighbors = &neighbors[..neighbor_count];

    if king == CENTER {
        return neighbors
            .iter()
            .all(|&square| position.board[square] == ATTACKER)
            && destination.is_none_or(|square| neighbors.contains(&square));
    }

    if neighbors.contains(&CENTER) {
        // The empty throne is one side of a three-attacker trap.  A normal
        // two-sided sandwich remains valid here too, so check both forms.
        let mut required = [0; 3];
        let mut required_count = 0;
        for &square in neighbors {
            if square != CENTER {
                required[required_count] = square;
                required_count += 1;
            }
        }
        let required = &required[..required_count];
        if !required.is_empty()
            && required
                .iter()
                .all(|&square| position.board[square] == ATTACKER)
            && destination.is_none_or(|square| required.contains(&square))
        {
            return true;
        }
    }

    // Away from the throne (and as an alternative next to it), two opposite
    // attackers capture the king.  This also works on a non-corner edge.
    for pair in [(0, 1), (2, 3)] {
        let Some(first) = step(king, DIRECTIONS[pair.0]) else {
            continue;
        };
        let Some(second) = step(king, DIRECTIONS[pair.1]) else {
            continue;
        };
        if position.board[first] == ATTACKER
            && position.board[second] == ATTACKER
            && destination.is_none_or(|square| square == first || square == second)
        {
            return true;
        }
    }
    false
}

fn play_unchecked(position: &Position, mv: u32) -> PlayResult {
    let from = move_from(mv);
    let to = move_to(mv);
    let piece = position.board[from];
    let side = side_of(piece);
    let mut next = *position;
    let mut captures = [0; 4];
    let mut capture_count = 0;

    next.board[from] = EMPTY;
    next.board[to] = piece;
    next.last_move = mv;
    next.ply = next.ply.saturating_add(1);

    if piece == KING && is_corner(to) {
        next.status = DEFENDERS_WIN;
    } else {
        capture_count = capture_soldiers(&mut next, to, side, &mut captures);
        if side == ATTACKERS && king_is_captured(&next, Some(to)) {
            next.status = ATTACKERS_WIN;
        } else if piece == KING && king_is_captured(&next, None) {
            // A king may not move into an already completed trap and become
            // invulnerable merely because both flanking squares are occupied.
            next.status = ATTACKERS_WIN;
        }
    }

    next.turn = other(side);
    if next.status == ONGOING && next.ply >= MAX_PLY {
        next.status = DRAW;
    }
    PlayResult {
        position: next,
        captures,
        capture_count,
    }
}

fn refresh_no_move_status(position: &mut Position) {
    if position.status == ONGOING && generate_moves(position).is_empty() {
        position.status = if position.turn == ATTACKERS {
            DEFENDERS_WIN
        } else {
            ATTACKERS_WIN
        };
    }
}

fn terminal_score(position: &Position, ply: u16) -> i32 {
    match position.status {
        ATTACKERS_WIN => {
            if position.turn == ATTACKERS {
                WIN_SCORE - ply as i32
            } else {
                -WIN_SCORE + ply as i32
            }
        }
        DEFENDERS_WIN => {
            if position.turn == DEFENDERS {
                WIN_SCORE - ply as i32
            } else {
                -WIN_SCORE + ply as i32
            }
        }
        DRAW => 0,
        _ => 0,
    }
}

fn king_distance_to_corner(square: usize) -> i32 {
    let (row, col) = coordinates(square);
    // A rook needs at most two moves to reach a corner.  This measure favors
    // centralization while still rewarding a king close to an exit line.
    let vertical = row.min(8 - row);
    let horizontal = col.min(8 - col);
    vertical.min(horizontal)
}

fn evaluate_attackers(position: &Position) -> i32 {
    let mut score = 0;
    let mut king = None;
    for (square, &piece) in position.board.iter().enumerate() {
        match piece {
            ATTACKER => score += 100,
            DEFENDER => score -= 135,
            KING => king = Some(square),
            _ => {}
        }
    }
    let Some(king) = king else { return WIN_SCORE };
    let (row, col) = coordinates(king);
    score += king_distance_to_corner(king) * 42;
    if king == CENTER {
        score += 35;
    }
    if is_edge(king) && !is_corner(king) {
        score += 35;
    }

    let mut king_mobility = 0;
    for direction in DIRECTIONS {
        let mut cursor = Some(king);
        while let Some(current) = cursor {
            cursor = step(current, direction);
            let Some(to) = cursor else { break };
            if position.board[to] != EMPTY {
                break;
            }
            if can_land(KING, to) {
                king_mobility += 1;
                if is_corner(to) {
                    score -= 180;
                }
            }
        }
    }
    score -= king_mobility * 7;

    for direction in DIRECTIONS {
        if let Some(square) = step(king, direction) {
            match position.board[square] {
                ATTACKER => score += 55,
                DEFENDER => score -= 28,
                _ => {}
            }
        }
    }

    // Attackers gain by closing in; defenders gain by keeping their guards
    // between the king and the nearest attackers.
    for (square, &piece) in position.board.iter().enumerate() {
        if piece != ATTACKER {
            continue;
        }
        let (r, c) = coordinates(square);
        let distance = (r - row).abs() + (c - col).abs();
        score += (18 - distance.min(18)) * 2;
    }
    score
}

#[inline]
fn evaluate_for_turn(position: &Position) -> i32 {
    let score = evaluate_attackers(position);
    if position.turn == ATTACKERS {
        score
    } else {
        -score
    }
}

fn move_order_score(position: &Position, mv: u32) -> i32 {
    let from = move_from(mv);
    let to = move_to(mv);
    let piece = position.board[from];
    let side = side_of(piece);
    let mut score = 0;
    if piece == KING && is_corner(to) {
        score += 500_000;
    }
    for direction in DIRECTIONS {
        if let Some(square) = step(to, direction) {
            match position.board[square] {
                ATTACKER if side == DEFENDERS => score += 160,
                DEFENDER if side == ATTACKERS => score += 160,
                KING if side == ATTACKERS => score += 220,
                _ => {}
            }
        }
    }
    if piece == KING {
        score -= king_distance_to_corner(to) * 12;
    } else if side == ATTACKERS {
        if let Some(king) = position.board.iter().position(|&p| p == KING) {
            let (r, c) = coordinates(to);
            let (kr, kc) = coordinates(king);
            score -= ((r - kr).abs() + (c - kc).abs()) * 3;
        }
    }
    score
}

fn order_moves(position: &Position, moves: &mut [u32]) {
    moves.sort_by_key(|&mv| Reverse(move_order_score(position, mv)));
}

fn negamax(
    position: &Position,
    depth: u8,
    mut alpha: i32,
    beta: i32,
    ply: u16,
    budget: &mut SearchBudget,
) -> i32 {
    if position.status != ONGOING {
        return terminal_score(position, ply);
    }
    budget.nodes = budget.nodes.saturating_add(1);
    if budget.nodes >= budget.limit {
        budget.aborted = true;
        return 0;
    }
    if depth == 0 {
        return evaluate_for_turn(position);
    }
    let mut moves = generate_moves(position);
    if moves.is_empty() {
        return -WIN_SCORE + ply as i32;
    }
    order_moves(position, &mut moves);
    let mut best = -INF;
    for mv in moves {
        let next = play_unchecked(position, mv).position;
        let score = -negamax(&next, depth - 1, -beta, -alpha, ply + 1, budget);
        if budget.aborted {
            return 0;
        }
        if score > best {
            best = score;
        }
        if score > alpha {
            alpha = score;
        }
        if alpha >= beta {
            break;
        }
    }
    best
}

fn search(position: &Position, level: u8, node_cap: u32) -> Option<u32> {
    let mut moves = generate_moves(position);
    if moves.is_empty() {
        return None;
    }
    let (max_depth, default_cap) = match level {
        1 => (2, 8_000),
        3 => (4, 90_000),
        _ => (3, 30_000),
    };
    let mut budget = SearchBudget {
        nodes: 0,
        limit: if node_cap == 0 { default_cap } else { node_cap },
        aborted: false,
    };
    order_moves(position, &mut moves);
    let mut best = moves[0];
    for depth in 1..=max_depth {
        let mut iteration_best = best;
        let mut iteration_score = -INF;
        let mut alpha = -INF;
        let mut completed = true;
        order_moves(position, &mut moves);
        for &mv in moves.iter() {
            let next = play_unchecked(position, mv).position;
            let score = -negamax(&next, depth - 1, -INF, -alpha, 1, &mut budget);
            if budget.aborted {
                completed = false;
                break;
            }
            if score > iteration_score {
                iteration_score = score;
                iteration_best = mv;
            }
            if score > alpha {
                alpha = score;
            }
        }
        if !completed {
            break;
        }
        best = iteration_best;
        if iteration_score >= WIN_SCORE / 2 {
            break;
        }
    }
    Some(best)
}

/// Reset the authoritative game to Linnaeus' initial Tablut position.
#[no_mangle]
pub extern "C" fn reset() {
    unsafe {
        STATE = initial_position();
        HISTORY_LEN = 0;
        CAPTURE_COUNT = 0;
        CAPTURE_BUFFER = [0; 4];
    }
}

/// Pointer to an 81-byte input buffer used by a worker to load a position.
#[no_mangle]
pub extern "C" fn load_ptr() -> *mut u8 {
    std::ptr::addr_of_mut!(LOAD_BOARD) as *mut u8
}

/// Load a position for stateless computer search.  The main game uses reset,
/// apply_move, and undo instead of this function.
#[no_mangle]
pub extern "C" fn load_position(turn: u8) {
    unsafe {
        if LOAD_BOARD.iter().any(|&piece| piece > KING) {
            STATE = initial_position();
        } else {
            STATE = Position::empty();
            STATE.board = LOAD_BOARD;
            STATE.turn = if turn == DEFENDERS {
                DEFENDERS
            } else {
                ATTACKERS
            };
            refresh_no_move_status(&mut STATE);
        }
        HISTORY_LEN = 0;
        CAPTURE_COUNT = 0;
    }
}

#[no_mangle]
pub extern "C" fn board_ptr() -> *const u8 {
    unsafe { std::ptr::addr_of!(STATE.board) as *const u8 }
}

#[no_mangle]
pub extern "C" fn moves_ptr() -> *mut u32 {
    std::ptr::addr_of_mut!(MOVE_BUFFER) as *mut u32
}

#[no_mangle]
pub extern "C" fn captures_ptr() -> *const u32 {
    std::ptr::addr_of!(CAPTURE_BUFFER) as *const u32
}

#[no_mangle]
pub extern "C" fn gen_moves() -> u32 {
    let moves = unsafe { generate_moves(&STATE) };
    let count = moves.len().min(MAX_MOVES);
    unsafe {
        for (index, &mv) in moves.iter().take(count).enumerate() {
            MOVE_BUFFER[index] = mv;
        }
    }
    count as u32
}

#[no_mangle]
pub extern "C" fn get_turn() -> u8 {
    unsafe { STATE.turn }
}

#[no_mangle]
pub extern "C" fn get_status() -> u8 {
    unsafe { STATE.status }
}

#[no_mangle]
pub extern "C" fn get_last_move() -> u32 {
    unsafe { STATE.last_move }
}

#[no_mangle]
pub extern "C" fn get_ply() -> u32 {
    unsafe { STATE.ply as u32 }
}

#[no_mangle]
pub extern "C" fn get_capture_count() -> u32 {
    unsafe { CAPTURE_COUNT as u32 }
}

/// Apply a packed move.  Returns 255 for an illegal move, otherwise the new
/// game status (0 ongoing, 1 attackers win, 2 defenders win, 3 draw).
#[no_mangle]
pub extern "C" fn apply_move(mv: u32) -> u8 {
    unsafe {
        if STATE.status != ONGOING || !generate_moves(&STATE).contains(&mv) {
            return INVALID;
        }
        if HISTORY_LEN >= MAX_HISTORY {
            return INVALID;
        }
        HISTORY[HISTORY_LEN] = STATE;
        HISTORY_LEN += 1;
        let result = play_unchecked(&STATE, mv);
        STATE = result.position;
        for (index, &square) in result.captures.iter().enumerate() {
            CAPTURE_BUFFER[index] = square as u32;
        }
        CAPTURE_COUNT = result.capture_count;
        refresh_no_move_status(&mut STATE);
        STATE.status
    }
}

#[no_mangle]
pub extern "C" fn undo() -> u8 {
    unsafe {
        if HISTORY_LEN == 0 {
            return INVALID;
        }
        HISTORY_LEN -= 1;
        STATE = HISTORY[HISTORY_LEN];
        CAPTURE_COUNT = 0;
        CAPTURE_BUFFER = [0; 4];
        STATE.status
    }
}

/// Search the currently loaded position without changing it.  The return
/// value is a packed move, or -1 when the side to move has no legal move.
#[no_mangle]
pub extern "C" fn choose_move(level: u8, node_cap: u32) -> i32 {
    unsafe {
        match search(&STATE, level, node_cap) {
            Some(mv) => mv as i32,
            None => -1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_setup_has_the_correct_armies() {
        let position = initial_position();
        assert_eq!(
            position.board.iter().filter(|&&p| p == ATTACKER).count(),
            16
        );
        assert_eq!(position.board.iter().filter(|&&p| p == DEFENDER).count(), 8);
        assert_eq!(position.board.iter().filter(|&&p| p == KING).count(), 1);
        assert_eq!(position.board[CENTER], KING);
        assert_eq!(position.turn, ATTACKERS);
    }

    #[test]
    fn rook_moves_cannot_jump_and_special_squares_are_restricted() {
        let mut position = Position::empty();
        position.board[CENTER] = KING;
        position.board[38] = DEFENDER;
        position.turn = DEFENDERS;
        let moves = generate_moves(&position);
        assert!(moves.contains(&pack_move(38, 39)));
        assert!(!moves.contains(&pack_move(38, 40)));
        assert!(!moves.contains(&pack_move(38, 41))); // cannot jump the king

        let mut position = Position::empty();
        position.board[80] = KING;
        position.board[4] = ATTACKER;
        position.turn = ATTACKERS;
        let moves = generate_moves(&position);
        assert!(!moves.contains(&pack_move(4, 0))); // corners are king-only
        assert!(!moves.contains(&pack_move(4, 40))); // throne is king-only
        assert!(moves.contains(&pack_move(4, 49))); // empty throne may be crossed
    }

    #[test]
    fn soldier_capture_is_simultaneous_and_uses_the_mover() {
        let mut position = Position::empty();
        position.turn = ATTACKERS;
        position.board[CENTER] = KING;
        position.board[21] = ATTACKER; // moves down to square 30
        position.board[31] = DEFENDER;
        position.board[32] = ATTACKER;
        position.board[29] = DEFENDER;
        position.board[28] = ATTACKER;
        let result = play_unchecked(&position, pack_move(21, 30));
        assert_eq!(result.capture_count, 2);
        assert_eq!(result.position.board[31], EMPTY);
        assert_eq!(result.position.board[29], EMPTY);
    }

    #[test]
    fn king_can_escape_to_a_corner() {
        let mut position = Position::empty();
        position.turn = DEFENDERS;
        position.board[4] = KING;
        let result = play_unchecked(&position, pack_move(4, 0));
        // The path is clear and the corner is a legal king destination.
        assert_eq!(result.position.status, DEFENDERS_WIN);
        assert_eq!(result.position.board[0], KING);
    }

    #[test]
    fn king_on_throne_needs_four_attackers() {
        let mut position = Position::empty();
        position.turn = ATTACKERS;
        position.board[CENTER] = KING;
        position.board[39] = ATTACKER;
        position.board[41] = ATTACKER;
        position.board[31] = ATTACKER;
        position.board[50] = ATTACKER;
        let result = play_unchecked(&position, pack_move(50, 49));
        assert_eq!(result.position.status, ATTACKERS_WIN);
    }

    #[test]
    fn king_beside_throne_can_be_sandwiched() {
        let mut position = Position::empty();
        position.turn = ATTACKERS;
        position.board[39] = KING;
        position.board[48] = ATTACKER;
        position.board[21] = ATTACKER;
        let result = play_unchecked(&position, pack_move(21, 30));
        assert_eq!(result.position.status, ATTACKERS_WIN);
    }

    #[test]
    fn king_cannot_move_into_a_completed_sandwich() {
        let mut position = Position::empty();
        position.turn = DEFENDERS;
        position.board[21] = KING;
        position.board[29] = ATTACKER;
        position.board[31] = ATTACKER;
        let result = play_unchecked(&position, pack_move(21, 30));
        assert_eq!(result.position.status, ATTACKERS_WIN);
    }

    #[test]
    fn search_returns_a_legal_move() {
        let position = initial_position();
        let mv = search(&position, 1, 2_000).unwrap();
        assert!(generate_moves(&position).contains(&mv));
    }

    #[test]
    fn exported_undo_restores_the_previous_position() {
        reset();
        unsafe {
            let before = STATE;
            let mv = generate_moves(&STATE)[0];
            assert_ne!(apply_move(mv), INVALID);
            assert_ne!(undo(), INVALID);
            assert_eq!(STATE, before);
        }
    }
}
