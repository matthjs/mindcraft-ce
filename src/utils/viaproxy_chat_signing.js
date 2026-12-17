// Lets an offline-mode bot behind ViaProxy sign its own chat and commands
// (needed for /msg on servers that require signed command arguments).
// Uses the chat key pair that ViaProxy stored for the Microsoft account
// whose Java name matches the name the server gave the bot.
// ViaProxy's own chat-signing must be off, or it sends a competing chat session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import minecraftData from 'minecraft-data';

// Where ViaProxy keeps its saves.json: the desktop proxy dir first, then the macOS launcher dir.
function savesPath() {
    const candidates = [
        process.env.VIAPROXY_SAVES,
        path.join(os.homedir(), 'herobrine-proxy', 'saves.json'),
        path.join(os.homedir(), 'Library/Application Support/Herobrine Minecraft Bot/saves.json'),
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return candidates[candidates.length - 1];
}

function loadKeys(username) {
    const saves = JSON.parse(fs.readFileSync(savesPath(), 'utf8'));
    const account = (saves.accountsV4 || []).find(a => a.minecraftProfile?.name === username);
    const certs = account?.minecraftPlayerCertificates;
    if (!certs?.keyPair) return null;
    if (certs.expireTimeMs && certs.expireTimeMs < Date.now()) {
        console.warn('[chat-signing] Stored chat keys expired; open ViaProxy once to refresh them.');
        return null;
    }
    return {
        public: crypto.createPublicKey({ key: Buffer.from(certs.keyPair.publicKey, 'base64'), format: 'der', type: 'spki' }),
        private: crypto.createPrivateKey({ key: Buffer.from(certs.keyPair.privateKey, 'base64'), format: 'der', type: 'pkcs8' }),
        expiresOn: new Date(certs.expireTimeMs),
        signatureV2: Buffer.from(certs.publicKeySignature, 'base64'),
    };
}

export function enableViaProxyChatSigning(bot) {
    const client = bot._client;
    client.once('login', () => {
        try {
            if (!minecraftData(client.version)?.supportFeature('useChatSessions')) return;
            const keys = loadKeys(client.username);
            if (!keys) {
                console.warn('[chat-signing] No stored chat keys for', client.username, '- /msg will stay unsigned.');
                return;
            }
            client.profileKeys = keys;
            client._session = { index: 0, uuid: crypto.randomUUID() };
            client.write('chat_session_update', {
                sessionUUID: client._session.uuid,
                expireTime: BigInt(keys.expiresOn.getTime()),
                publicKey: keys.public.export({ type: 'spki', format: 'der' }),
                signature: keys.signatureV2,
            });
            console.log('[chat-signing] Chat session started for', client.username);
        } catch (error) {
            delete client.profileKeys;
            delete client._session;
            console.warn('[chat-signing] Could not start chat session:', error.message);
        }
    });
}
