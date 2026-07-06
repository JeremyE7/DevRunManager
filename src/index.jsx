#!/usr/bin/env node
import React from 'react'
import { render } from 'ink'
import { loadConfig, flattenConfig } from './config.js'
import { ProcessManager } from './process.js'
import App from './App.jsx'
import { resolve, normalize } from 'path'
import { homedir } from 'os'

const cfgPath = process.argv[2] ?? 'mf-config.yaml'
const cfg = loadConfig(cfgPath)
const services = flattenConfig(cfg)

const manager = new ProcessManager()

const expandPath = p => p.startsWith('~') ? resolve(homedir(), p.slice(2)) : resolve(p)

// Start essentials immediately
for (const svc of services) {
  if (svc.essential) {
    manager.start(svc.name, expandPath(svc.path), svc.command)
  }
}

const { waitUntilExit } = render(
  React.createElement(App, { services, folders: cfg.folders, manager }),
  { exitOnCtrlC: false }
)

await waitUntilExit()

// Wait for all processes to actually terminate before exiting
await manager.onAllStopped()
process.exit(0)
