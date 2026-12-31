const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const db = new Database(path.join(root, 'marrowby.db'));
db.exec(fs.readFileSync(path.join(root, 'schema.sql'), 'utf8'));

module.exports = db;
