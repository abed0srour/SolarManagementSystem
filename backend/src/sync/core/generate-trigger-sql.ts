import { writeFileSync } from 'fs';
import { resolve } from 'path';
import { triggerSql } from './sync-tables';

writeFileSync(resolve(__dirname, '../../../../desktop/sql/002_sync_triggers.sql'), triggerSql());
console.log('wrote desktop/sql/002_sync_triggers.sql');
