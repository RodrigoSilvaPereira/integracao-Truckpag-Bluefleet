'use strict';
const { connectLab } = require('./cluster');

process.once('message', async ({ opts, data }) => {
  let db;
  try {
    db = await connectLab(opts, data);
    const task = await db.reserve('lab_worker', 180);
    process.send({ task });
  } catch { process.exitCode = 1; }
  finally { await db?.close(); process.disconnect(); }
});
