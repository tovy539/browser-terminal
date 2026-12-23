# Remote control

C++ remote desktop components for browser-terminal.

Build outputs are intentionally not committed:

- `bin/remote-agent-linux-amd64` — beacon target agent
- `bin/remote-relay` — server-side session relay
- `remote/web/` — browser client assets

## Linux X11 agent

```bash
bash remote/cxx/build-agent.sh linux
cp remote/cxx/dist/linux-amd64/remote-agent bin/remote-agent-linux-amd64
```

The agent has two entry modes:

```bash
remote-agent --check-graphics
remote-agent --bind 127.0.0.1 --port 0 --name MyPC
```

`--check-graphics` lists every usable X11/XWayland display (`display`/`width`/`height` for the
current pick plus a `displays` array of `{name,width,height}`) and exits without starting capture.
The "开始远程控制" dialog turns that list into a picker; the chosen name is passed back as
`display` when the session starts and becomes `DISPLAY` for the agent on that machine.
The beacon download package contains `bin/remote-agent` (Windows: `bin/remote-agent.exe`) next to
`bt_agent`. Runtime checks that file in the beacon's own `bin/` directory; if it is missing, the
server uploads it once. It is not copied to `/tmp` and is not transferred for every session. An
existing file is used as-is. To intentionally update and replace it during debugging, stop the
remote session and start the server with `REMOTE_AGENT_UPDATE=1`; it stops the old agent before
writing the new one.
During remote control the server starts it on loopback and creates a temporary direct port mapping
or cloudflared hole to it. The agent does not register with the relay and has no public LRD/LRPX
registration port.

Video configuration is sent by the web client as `VIDEO_CONTROL` (message type 17), 24 bytes:
u32 width,height,fps,bitrate; u8 colorMode,brightness,contrast,saturation; reserved[4].
It is device-level and shared by all viewers. Capture stays at native resolution; only the encoded
stream is scaled/filtered.

## Relay

```bash
bash remote/cxx/build-relay.sh
cp remote/cxx/dist/linux-amd64/remote-relay bin/remote-relay
```

Direct-session mode:

```bash
remote-relay --target 127.0.0.1:<transportPort> \
  --http-bind 127.0.0.1 --http-port <webPort> --no-https \
  --web-root remote/web --base-path /svc/remote/<sessionId>
```

The server runs one relay process per remote-control session. Access is always through
browser-terminal's authenticated reverse proxy at `/svc/remote/<sessionId>/`.

## Debug logs

By default the launched agent's stdout/stderr goes to `/dev/null` and no `remote-agent-<session>.log`
is created. To debug, start browser-terminal with `REMOTE_AGENT_DEBUG=1`; the agent is then launched
with `--debug` and its output is written to `<beacon bin>/remote-agent-<session>.log`.

## Audio

Default builds have audio disabled. Build with `REMOTE_AUDIO=1` to include the audio capture path;
that path expects an external AAC encoder (ffmpeg) and is not part of the default package.
