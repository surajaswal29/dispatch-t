# Contributing

Thanks for taking a look. Bug reports, ideas and pull requests are all welcome.

## Reporting a bug

Open an [issue](https://github.com/surajaswal29/dispatch-t/issues/new/choose) and
pick "Bug report". The form asks for your macOS, Dispatch and Claude Code
versions, because most bugs depend on one of the three.

## Working on the code

You need Node.js (the version in `.nvmrc`), Rust (rustup installs the version in
`src-tauri/rust-toolchain.toml` for you) and the Xcode command line tools.

```sh
npm install
npm run tauri dev
```

Before you open a pull request, run the same checks CI runs:

```sh
npm run check
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

`npm run format` and `cargo fmt` fix formatting for you.

A few things that keep reviews quick:

- Keep a pull request to one change. Two small PRs get merged faster than one big one.
- If you change how a session's state is detected, say which Claude Code version
  you tested with. The hook events change between releases.
- For a new feature, open an issue first so we can agree on the idea before you
  spend time on it.

## License

By contributing, you agree that your work is released under the [MIT License](LICENSE).
