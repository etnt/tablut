# Tablut — The King's Table

A self-contained, offline Tablut game with a Rust/WebAssembly rules engine
and computer opponent.

## Play

Open **`index.html`** in a current browser. No server, install, account,
network request, or external asset is required. The compiled Wasm module is
embedded in the HTML.

Or play it [here](https://etnt.github.io/tablut)

- Choose **Defenders** (protect the king) or **Attackers** (capture the king).
- Choose **Novice**, **Tactician**, or **Jarl** computer strength.
- Select a piece, then select a highlighted destination.
- Use **Undo**, **Flip board**, **New game**, and the sound toggle as needed.
- Keyboard: arrow keys move around the board, Enter/Space selects, Escape cancels, `U` undoes, `N` starts a new game, `F` flips, `M` mutes, and `?` opens the rules.

The computer searches in a Web Worker. If a browser blocks Workers
(including some restrictive `file://` configurations), the same Rust export
runs as a main-thread fallback.

## Rules implemented

This is the 9×9 Linnaeus setup: 16 attackers, 8 defenders, and one king.
Attackers move first. The game uses the **corner-escape variant** described
in `BACKGROUND.md`:

- Pieces move orthogonally like rooks and cannot jump.
- Only the king may stop on the throne or a corner; other pieces may cross an empty special square.
- Soldiers are captured by orthogonal sandwiches, including sandwiches against an empty hostile throne or corner. Multiple captures resolve simultaneously.
- The king wins for the defenders by reaching any corner.
- The king is trapped by four attackers on the throne, three attackers plus the throne beside it, or two opposite attackers elsewhere. Moving the king into a completed trap loses.
- A player with no legal move loses. The game is drawn after 120 moves per side.

The rules panel in the game repeats these choices so the variant is explicit.

## Rebuild

Requirements: Rust with the `wasm32-unknown-unknown` target and Python 3.

```sh
rustup target add wasm32-unknown-unknown
cargo test
python3 build.py
```

`build.py` compiles the Rust `cdylib`, base64-embeds the Wasm, and inlines
`web/styles.css` and `web/app.js` into the generated **`index.html`**.
If `wasm-opt` is installed, the build also applies `-Oz` optimization.

Source layout:

- `src/lib.rs` — authoritative rules, move generation, captures, win detection, undo, and alpha-beta computer search.
- `web/template.html` — accessible HTML shell.
- `web/styles.css` — responsive Nordic table styling and reduced-motion support.
- `web/app.js` — board interaction, Web Worker integration, fallback, and subtle Web Audio effects.
- `build.py` — reproducible single-file build.

The Rust engine uses a small raw C ABI rather than wasm-bindgen, keeping the
generated HTML dependency-free.

## GitHub Pages

`.github/workflows/deploy-pages.yml` tests the Rust engine, rebuilds the
single-file app, and publishes only the generated `index.html`. It runs on
every push to `main` and can also be started manually with **Actions → Deploy
Tablut to GitHub Pages → Run workflow**.

One-time repository setup:

1. Open **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**.
3. Push to `main` or run the workflow manually.

For this repository, the expected site URL is
`https://etnt.github.io/tablut/`. The app uses no absolute asset paths, so it
also works when served from a project subpath.
