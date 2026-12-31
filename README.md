# WhatsApp CRM

A self-hosted workspace for managing WhatsApp enquiries, sales follow-ups, and customer conversations.

- Shared inbox with assignment, notes, saved replies, and message delivery status.
- Contacts, configurable deal pipelines, and team activity reporting.
- WhatsApp broadcasts, guided conversations, and no-code automations.
- AI-assisted replies, voice-note transcription and replies, and sales support for qualification, callbacks, and appointments.
- A local sample-data dashboard at `/demo-dashboard`.

## Local setup

1. Install the Node.js version specified in [package.json](package.json) and run `npm ci`.
2. Copy `.env.local.example` to `.env.local` and configure your Supabase project and provider credentials.
3. Apply the migrations in [supabase/migrations](supabase/migrations) to your development database.
4. Run `npm run dev` and open [the local app](http://localhost:3000).
5. Connect your WhatsApp provider in Settings. Available messaging features depend on the provider and enabled configuration.

Run `npm run typecheck` and `npm test` to verify local changes. See the [REST API guide](docs/public-api.md) and [MCP guide](docs/mcp.md) for integrations.

## License and credits

Tejas Patil developed the custom dashboard, messaging integrations, and AI-assisted sales workflows. The project includes an MIT-licensed foundation by Arnas Donauskas and contributors. See [LICENSE](LICENSE) for the original copyright notice and license terms.
