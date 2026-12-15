'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

// flock locks the open file description shared by fd 3 and the parent.
// Keep it open across read, validation and rename, as in access.py.
function locked(write) {
  return options => {
    const dir = path.dirname(options.config || options.file);
    fs.mkdirSync(dir, {recursive:true, mode:0o700});
    const fd = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_RDONLY);
    try {
      execFileSync('/usr/bin/flock', ['-x', '-w', '10', '3'], {stdio:['ignore','ignore','pipe',fd]});
      return write(options);
    } finally { fs.closeSync(fd); }
  };
}
module.exports = {locked};
