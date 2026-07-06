import { readFileSync } from 'fs'
import { load } from 'js-yaml'

/**
 * @typedef {{ name: string, path: string, command: string, essential: boolean, port?: number }} Service
 * @typedef {{ name: string, essential?: boolean, services?: Service[] }} Folder
 * @typedef {{ services: Service[], folders?: Folder[] }} Config
 */

/** @param {string} filePath @returns {Config} */
export function loadConfig(filePath) {
  return load(readFileSync(filePath, 'utf8'))
}

/**
 * Flatten folders into a list of services for backward compatibility
 * @param {Config} cfg
 * @returns {Service[]}
 */
export function flattenConfig(cfg) {
  const services = [...(cfg.services ?? [])]
  
  if (cfg.folders) {
    for (const folder of cfg.folders) {
      if (folder.services) {
        for (const svc of folder.services) {
          // Avoid duplicates if a service appears in both places
          if (!services.find(s => s.name === svc.name)) {
            services.push(svc)
          }
        }
      }
    }
  }
  
  return services
}

/**
 * Try to detect a port number from a service command string.
 * Supports: --urls http://host:PORT, --port PORT, :PORT in last arg segment
 * @param {string} command
 * @returns {number|null}
 */
export function detectPortFromCommand(command) {
  if (!command) return null

  // --urls http://localhost:PORT  or  --urls https://host:PORT/path
  const urlMatch = command.match(/--urls\s+\S*:(\d+)/)
  if (urlMatch) return parseInt(urlMatch[1], 10)

  // --port PORT
  const portMatch = command.match(/--port\s+(\d+)/)
  if (portMatch) return parseInt(portMatch[1], 10)

  // :PORT followed by space or end-of-string (catches things like :1873)
  const colonMatch = command.match(/:(\d{4,5})(?:\s|$)/)
  if (colonMatch) return parseInt(colonMatch[1], 10)

  return null
}
