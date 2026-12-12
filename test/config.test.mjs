import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  createConfigLoader,
  DEFAULT_CONFIG,
  DEFAULT_GATEWAY_URL,
  expandHomePath,
  normalizeConfig,
  normalizeGatewayAddr,
  resolveConfigFilePath,
  resolveGatewayUrl,
  resolveMagpieDir,
} from "../src/config.mjs"

test("resolveMagpieDir resolves default data directory on Linux, macOS, and Windows", () => {
  const noneExist = () => false

  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/home/alice" },
      platform: "linux",
      homedir: "/home/alice",
      cwd: "/tmp/other",
      existsSync: noneExist,
    }),
    "/home/alice/.config/magpie",
  )

  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/Users/alice" },
      platform: "darwin",
      homedir: "/Users/alice",
      cwd: "/Users/alice",
      existsSync: noneExist,
    }),
    "/Users/alice/.config/magpie",
  )

  assert.equal(
    resolveMagpieDir({
      env: { USERPROFILE: "C:\\Users\\Alice", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
      platform: "win32",
      homedir: "C:\\Users\\Alice",
      cwd: "C:\\Users\\Alice",
      existsSync: noneExist,
    }),
    "C:\\Users\\Alice\\.config\\magpie",
  )
})

test("resolveMagpieDir honors XDG_CONFIG_HOME, platform secondary dirs, plugin-work parent, and env overrides", () => {
  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/home/alice", XDG_CONFIG_HOME: "/custom/xdg" },
      platform: "linux",
      homedir: "/home/alice",
      cwd: "/home/alice",
      existsSync: () => false,
    }),
    "/custom/xdg/magpie",
  )

  // macOS Application Support fallback when ~/.config/magpie does not exist
  const macAppSupport = "/Users/alice/Library/Application Support/magpie"
  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/Users/alice" },
      platform: "darwin",
      homedir: "/Users/alice",
      cwd: "/Users/alice",
      existsSync: (p) => p === `${macAppSupport}/gateway.json`,
    }),
    macAppSupport,
  )

  // Windows %APPDATA%\magpie fallback when %USERPROFILE%\.config\magpie has no marker
  const winAppData = "C:\\Users\\Alice\\AppData\\Roaming\\magpie"
  assert.equal(
    resolveMagpieDir({
      env: { USERPROFILE: "C:\\Users\\Alice", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
      platform: "win32",
      homedir: "C:\\Users\\Alice",
      cwd: "C:\\Users\\Alice",
      existsSync: (p) => p === `${winAppData}\\gateway.json`,
    }),
    winAppData,
  )

  // plugin-work resolves back to parent Magpie config directory when gateway.json sits alongside
  assert.equal(
    resolveMagpieDir({
      magpieDir: "C:\\Users\\Alice\\.config\\magpie\\plugin-work",
      env: { USERPROFILE: "C:\\Users\\Alice" },
      platform: "win32",
      homedir: "C:\\Users\\Alice",
      existsSync: (p) => p === "C:\\Users\\Alice\\.config\\magpie\\gateway.json",
    }),
    "C:\\Users\\Alice\\.config\\magpie",
  )

  // SOFT_REFUSAL_MAGPIE_DIR overrides explicit input directory
  assert.equal(
    resolveMagpieDir({
      magpieDir: "/home/alice/.config/magpie",
      env: { HOME: "/home/alice", SOFT_REFUSAL_MAGPIE_DIR: "~/custom-magpie" },
      platform: "linux",
      homedir: "/home/alice",
      existsSync: () => false,
    }),
    "/home/alice/custom-magpie",
  )
})

test("normalizeGatewayAddr and resolveGatewayUrl handle IPv6 wildcard, Windows gateway.json, and env overrides", () => {
  assert.equal(normalizeGatewayAddr("[::]:3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayAddr("0.0.0.0:3426"), "http://127.0.0.1:3426")
  assert.equal(normalizeGatewayAddr(":3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayAddr("https://gateway.example.com/"), "https://gateway.example.com")

  const winMagpieDir = "C:\\Users\\Alice\\.config\\magpie"
  const winGatewayPath = "C:\\Users\\Alice\\.config\\magpie\\gateway.json"
  assert.equal(
    resolveGatewayUrl("", winMagpieDir, {
      env: {},
      platform: "win32",
      existsSync: (p) => p === winGatewayPath,
      readFileSync: () => JSON.stringify({ addr: "127.0.0.1:3425" }),
    }),
    "http://127.0.0.1:3425",
  )

  assert.equal(
    resolveGatewayUrl("", "/home/alice/.config/magpie", {
      env: { MAGPIE_ADDR: "[::]:4444" },
      platform: "linux",
      existsSync: () => false,
    }),
    "http://127.0.0.1:4444",
  )

  assert.equal(
    resolveGatewayUrl("", "/home/alice/.config/magpie", {
      env: {},
      platform: "linux",
      existsSync: () => false,
    }),
    DEFAULT_GATEWAY_URL,
  )
})

test("expandHomePath, resolveConfigFilePath, and normalizeConfig handle Windows and POSIX log paths", () => {
  assert.equal(
    expandHomePath("~/logs/router.jsonl", { platform: "win32", homedir: "C:\\Users\\Alice" }),
    "C:\\Users\\Alice\\logs\\router.jsonl",
  )

  assert.equal(
    resolveConfigFilePath({
      magpieDir: "C:\\Users\\Alice\\.config\\magpie",
      env: {},
      platform: "win32",
      homedir: "C:\\Users\\Alice",
    }),
    "C:\\Users\\Alice\\.config\\magpie\\soft-refusal-router.json",
  )

  const winCfg = normalizeConfig(
    { logFile: "logs\\router.jsonl" },
    {
      magpieDir: "C:\\Users\\Alice\\.config\\magpie",
      env: {},
      platform: "win32",
      homedir: "C:\\Users\\Alice",
      existsSync: () => false,
    },
  )
  assert.equal(winCfg.logFile, "C:\\Users\\Alice\\.config\\magpie\\logs\\router.jsonl")
  assert.equal(winCfg.routes.default.primary, DEFAULT_CONFIG.routes.default.primary)
})

test("createConfigLoader reloads automatically when gateway.json changes", () => {
  const workRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".test-work")
  fs.mkdirSync(workRoot, { recursive: true })
  const cfgDir = fs.mkdtempSync(path.join(workRoot, "srr-gw-"))
  const gwPath = path.join(cfgDir, "gateway.json")
  try {
    fs.writeFileSync(gwPath, JSON.stringify({ addr: "127.0.0.1:3425" }))
    const getConfig = createConfigLoader({ magpieDir: cfgDir, env: {} })
    assert.equal(getConfig().gatewayUrl, "http://127.0.0.1:3425")

    fs.writeFileSync(gwPath, JSON.stringify({ addr: "[::]:3499" }))
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(gwPath, future, future)
    assert.equal(getConfig().gatewayUrl, "http://127.0.0.1:3499")
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true })
  }
})
