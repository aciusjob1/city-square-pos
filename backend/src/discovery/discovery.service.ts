import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createSocket, RemoteInfo, Socket } from 'node:dgram';
import { hostname } from 'node:os';

export const DISCOVERY_REQUEST = 'CITYSQUARE_POS_DISCOVER_V1';
export const DISCOVERY_RESPONSE = 'CITYSQUARE_POS_V1';
export const DEFAULT_DISCOVERY_PORT = 3099;

@Injectable()
export class DiscoveryService implements OnModuleInit, OnModuleDestroy {
  private socket: Socket | null = null;

  onModuleInit(): void {
    const port = this.discoveryPort();
    const appPort = this.appPort();
    const tls = this.tlsEnabled();
    const name = hostname().replace(/[|\r\n]/g, '');
    this.socket = createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('error', (error: Error) => {
      console.warn('[discovery] responder unavailable: ' + error.message);
    });
    this.socket.on('message', (message: Buffer, remote: RemoteInfo) => {
      if (message.toString('utf8').trim() !== DISCOVERY_REQUEST) return;
      const reply = [DISCOVERY_RESPONSE, name, String(appPort), tls ? '1' : '0', name].join('|');
      this.socket?.send(Buffer.from(reply, 'utf8'), remote.port, remote.address);
    });
    this.socket.bind(port, '0.0.0.0', () => {
      console.log('Server discovery responder on udp://0.0.0.0:' + port);
    });
  }

  onModuleDestroy(): void {
    this.socket?.close();
    this.socket = null;
  }

  private appPort(): number {
    const parsed = parseInt((process.env.PORT || '').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : 3000;
  }

  private discoveryPort(): number {
    const parsed = parseInt((process.env.DISCOVERY_PORT || '').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed < 65536
      ? parsed
      : DEFAULT_DISCOVERY_PORT;
  }

  private tlsEnabled(): boolean {
    const pfx = (process.env.TLS_PFX_PATH || '').trim();
    const key = (process.env.TLS_KEY_PATH || '').trim();
    return (pfx.length > 0) !== (key.length > 0);
  }
}
