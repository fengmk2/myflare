import { integer, sqliteTable, text } from 'void/schema-d1';

export const messages = sqliteTable('demo_messages', {
  id: integer('id').primaryKey(),
  message: text('message').notNull(),
});
