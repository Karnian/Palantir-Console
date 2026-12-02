'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Keys match the uppercase template placeholders. The template quotes each argument.
function fillSessionHostUnit(values) {
  const template = fs.readFileSync(path.join(__dirname, 'palantir-session-host.service.in'), 'utf8');
  return template.replace(/@([A-Z][A-Z0-9_]*)@/g, (_placeholder, field) => {
    const value = values?.[field];
    if (typeof value !== 'string' || value.length === 0 || /[\s"'%$\\\p{Cc}]/u.test(value)) {
      throw Object.assign(new Error('invalid_session_host_unit_value'), { code: 'invalid_session_host_unit_value', field });
    }
    return value;
  });
}

module.exports = { fillSessionHostUnit };
