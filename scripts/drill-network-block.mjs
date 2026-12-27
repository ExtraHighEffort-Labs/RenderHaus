import net from 'node:net';
import http from 'node:http';
import https from 'node:https';

function blocked() { throw new Error('Outbound networking disabled during restore drill'); }
// Incoming HTTP still uses listen; only client connection entry points are disabled.
globalThis.fetch = blocked;
net.connect = blocked;
net.createConnection = blocked;
http.request = blocked;
http.get = blocked;
https.request = blocked;
https.get = blocked;
