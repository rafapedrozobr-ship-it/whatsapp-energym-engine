const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');

/**
 * Persists Baileys auth credentials and Signal keys in PostgreSQL
 * so ephemeral cloud hosts (e.g. Render Free) retain the WhatsApp session across restarts.
 */
async function usePostgresAuthState(sql, sessionKey = 'energym') {
  await sql`CREATE SCHEMA IF NOT EXISTS avalie`;
  await sql`
    CREATE TABLE IF NOT EXISTS avalie.whatsapp_auth (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at BIGINT
    )
  `;

  const writeData = async (key, data) => {
    const id = `${sessionKey}:${key}`;
    const payload = JSON.stringify(data, BufferJSON.replacer);
    const now = Date.now();
    await sql`
      INSERT INTO avalie.whatsapp_auth (id, data, updated_at)
      VALUES (${id}, ${payload}, ${now})
      ON CONFLICT (id) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at
    `;
  };

  const readData = async (key) => {
    const id = `${sessionKey}:${key}`;
    const rows = await sql`SELECT data FROM avalie.whatsapp_auth WHERE id = ${id}`;
    if (!rows.length) return null;
    return JSON.parse(rows[0].data, BufferJSON.reviver);
  };

  const removeData = async (key) => {
    const id = `${sessionKey}:${key}`;
    await sql`DELETE FROM avalie.whatsapp_auth WHERE id = ${id}`;
  };

  const clearAuth = async () => {
    const prefix = `${sessionKey}:%`;
    await sql`DELETE FROM avalie.whatsapp_auth WHERE id LIKE ${prefix}`;
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              result[id] = value;
            })
          );
          return result;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(key, value) : removeData(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
    clearAuth,
  };
}

module.exports = { usePostgresAuthState };
