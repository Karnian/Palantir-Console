'use strict';

const http = require('node:http');
const net = require('node:net');

const entry = process.argv[2];
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  // The fixture's health probe is the only listener this process may open.
  if (Number(args[0]) !== 0 || args[1] !== '127.0.0.1') throw new Error('unexpected_smoke_listener');
  this.once('listening', () => {
    net.Server.prototype.listen = () => { throw new Error('unexpected_smoke_listener'); };
    const port = this.address().port;
    const probe = () => http.get({ hostname: '127.0.0.1', port, path: '/api/health', agent: false }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        try {
          const health = JSON.parse(body);
          if (response.statusCode !== 200 || health.status !== 'ok') process.exit(1);
          if (health.ready === false) return setTimeout(probe, 100);
          process.exit(0);
        } catch { process.exit(1); }
      });
    }).on('error', () => process.exit(1));
    probe();
  });
  return listen.apply(this, args);
};

require(entry);
