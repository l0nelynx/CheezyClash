import { isIP } from 'node:net'
import { get as httpsGet } from 'node:https'

// The loopback tunnel can reach only api.ipify.org:443 through the exit. Validate
// its TLS identity even though the TCP socket connects to a local port.
export function checkExitTunnel(port: number): Promise<{ ip: string; at: number }> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error('Exit IP check failed. Check the first hop and proxy credentials.'))
    const request = httpsGet({ host: '127.0.0.1', port, path: '/', servername: 'api.ipify.org',
      headers: { Host: 'api.ipify.org' }, agent: false, signal: AbortSignal.timeout(10000) }, response => {
      let body = ''
      response.on('error', fail)
      response.on('data', chunk => {
        body += chunk
        if (body.length > 128) request.destroy(Error('Invalid IP response'))
      })
      response.on('end', () => {
        const ip = body.trim()
        if (response.statusCode === 200 && isIP(ip)) resolve({ ip, at: Date.now() })
        else fail()
      })
    })
    request.on('error', fail)
  })
}
