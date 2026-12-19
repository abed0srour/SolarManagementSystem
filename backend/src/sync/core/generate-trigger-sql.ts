import { writeFileSync } from 'fs';
import { resolve } from 'path';
import { feedTriggerSql, triggerSql } from './sync-tables';

const sql = resolve(__dirname, '../../../../desktop/sql');
writeFileSync(resolve(sql, '002_sync_triggers.sql'), triggerSql());
writeFileSync(resolve(sql, '004_cloud_feed_triggers.sql'), feedTriggerSql());
console.log('wrote desktop/sql/002_sync_triggers.sql and 004_cloud_feed_triggers.sql');
