<p align="center">
  <img src="./apps/desktop/assets/app-icon.png" width="96" height="96" alt="Isagi logo" />
</p>

<h1 align="center">Isagi</h1>

<p align="center"><code>// a harness for the harness</code></p>

Isagi is a meta-harness—the foundation for building AI software factories that are reliable, traceable, and empirically improvable. Durable TypeScript workflows handle prompts, handoffs, waits, retries, and human gates; every execution, reply, event, and checkpoint is recorded so you can inspect what happened, change the workflow, and see whether it actually got better; and resumable worktree rooms keep each line of work focused.

It sits above the coding agents you already use instead of replacing them. Run it as a desktop app, host it headless on a server with its bundled web UI, or drive it straight from the CLI. Isagi itself is built every day with its own workflows. Nobody gets replaced here, least of all you.

## Why Isagi?

Isagi is a character from the anime _Blue Lock_ whose defining ability is spatial awareness. This tool works on the same idea: it understands what each agent is doing through workflows and gives that work a focused, organized room. That is where the name comes from.

Yes, it is an anime reference. It is also the most accurate description we had.

## Desktop app (macOS & Linux)

Download the latest build for your platform:

| Platform              | Download                                                                                                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS — Apple silicon | [DMG](https://github.com/YourTechBudStudio/Isagi/releases/latest/download/Isagi-mac-arm64.dmg)                                                                                                                        |
| macOS — Intel         | [DMG](https://github.com/YourTechBudStudio/Isagi/releases/latest/download/Isagi-mac-x64.dmg)                                                                                                                          |
| Linux — x86-64        | [AppImage](https://github.com/YourTechBudStudio/Isagi/releases/latest/download/Isagi-linux-x86_64.AppImage) · [installer](https://github.com/YourTechBudStudio/Isagi/releases/latest/download/install-isagi-linux.sh) |

### macOS

Download the DMG for your Mac, open it, and drag Isagi into Applications. The usual drag-into-the-folder ritual.

### Linux

Download the latest AppImage and installer, then run the installer as your normal user:

```sh
curl -fLO https://github.com/YourTechBudStudio/Isagi/releases/latest/download/Isagi-linux-x86_64.AppImage
curl -fLO https://github.com/YourTechBudStudio/Isagi/releases/latest/download/install-isagi-linux.sh
sh ./install-isagi-linux.sh
```

The installer registers Isagi with your application menu and places the AppImage in a user-writable location so automatic updates can replace it. Do not run it with `sudo` — an auto-updater that cannot write to its own binary is just a notification.

## CLI & server (macOS, Linux, Windows)

To run Isagi headless, host it on a remote machine, or operate it from a terminal, install [`@yourtechbudstudio/isagi`](./apps/cli/README.md) (requires Node.js `^24 || ^26`):

```sh
npm install --global @yourtechbudstudio/isagi
isagi serve
```

`isagi serve` starts the runtime, serves the bundled web UI, and prints `ISAGI_RUNTIME_READY` with the URL to open in your browser. Pass `--port 11299` for a fixed port or `--host 0.0.0.0` to listen on every interface (put HTTPS in front of it for remote access, such as `tailscale serve`).

**Windows:** there is no Windows desktop installer yet. Install the CLI above, run `isagi serve`, and use Isagi in your browser.

The same `isagi` binary also operates a running runtime (`workspace`, `projects`, `worktrees`, `commands`, `surfaces`, `panes`, `agents`, and `workflows`). See [`apps/cli/README.md`](./apps/cli/README.md) for `serve` options and CLI usage.

## Post-installation

Get the workflows and agent skills we use to build Isagi itself from [`coding-harness-config`](https://github.com/YourTechBud/coding-harness-config), then follow that repository's setup instructions. Isagi runs without them; it is just quieter about what it can do.

Isagi also ships a built-in `isagi-docs` skill you can enable per harness in settings so your agents know how to configure Isagi, author workflows, and drive the CLI themselves.

## License

Except where otherwise noted, Isagi's original software and documentation are licensed under the [Apache License 2.0](./LICENSE).

The app logo files ([`app-icon.png`](./apps/desktop/assets/app-icon.png), [`app-icon-linux.png`](./apps/desktop/assets/app-icon-linux.png), [`app-icon.icns`](./apps/desktop/assets/app-icon.icns), and the web favicons under [`apps/web/public/`](./apps/web/public/)) are licensed separately under the [Creative Commons Attribution 4.0 International License](./apps/desktop/assets/LOGO-LICENSE.md). Bundled third-party materials retain the licenses identified alongside those materials.

`// built for developers who ship`
