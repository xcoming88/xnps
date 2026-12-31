const Server = require('./server.js');
const Handler = require('./handler.js');

const mmsrv = {
    Server: Server,
    Handler: Handler,
    secretKey: process.env.MMSRV_SECRET_KEY || "change-me-in-env-or-config"
};

// Expose to global scope so demo.js can use `mmsrv.Server` directly
if (typeof global !== 'undefined') {
    global.mmsrv = mmsrv;
}

module.exports = mmsrv;
