import { z } from 'zod';
import { MongoClient } from 'mongodb';
import { logger } from '../utils/logger.js';
import { ALLOW_WRITE_PROPERTY, allowWriteSchema, assertWriteAllowed, findPipelineWrite } from '../utils/writeGuard.js';

const WRITE_ACTIONS: ReadonlySet<string> = new Set(['insert', 'update', 'delete', 'createIndex']);

/**
 * MongoDB Connection Manager
 * Manages MongoDB connections with pooling and cleanup
 */
class MongoConnectionManager {
  private connections = new Map<string, { client: MongoClient; lastUsed: number }>();
  private maxConnections = 5;
  private maxIdleTime = 10 * 60 * 1000;

  async connect(connectionString: string): Promise<string> {
    if (this.connections.size >= this.maxConnections) {
      throw new Error(`Maximum connections (${this.maxConnections}) reached`);
    }

    const connectionId = `mongo-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    logger.info('Creating MongoDB connection', { connectionId });

    const client = new MongoClient(connectionString);
    await client.connect();

    this.connections.set(connectionId, {
      client,
      lastUsed: Date.now(),
    });

    logger.info('MongoDB connection established', { connectionId });
    return connectionId;
  }

  getClient(connectionId: string): MongoClient {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      throw new Error(`Connection ${connectionId} not found`);
    }

    connection.lastUsed = Date.now();
    return connection.client;
  }

  async disconnect(connectionId: string): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      return;
    }

    logger.info('Disconnecting MongoDB connection', { connectionId });
    await connection.client.close();
    this.connections.delete(connectionId);
  }

  async disconnectAll(): Promise<void> {
    const promises = Array.from(this.connections.entries()).map(([id, conn]) =>
      conn.client
        .close()
        .catch((err) =>
          logger.error('Error closing MongoDB connection', err, { connectionId: id }),
        ),
    );

    await Promise.all(promises);
    this.connections.clear();
    logger.info('All MongoDB connections closed');
  }

  async cleanup(): Promise<void> {
    const now = Date.now();
    const toRemove: string[] = [];

    for (const [id, conn] of this.connections.entries()) {
      if (now - conn.lastUsed > this.maxIdleTime) {
        toRemove.push(id);
      }
    }

    // runs from a timer: an escaped rejection ends the whole server (index.ts unhandledRejection)
    for (const id of toRemove) {
      try {
        await this.disconnect(id);
      } catch (err) {
        logger.error('Error closing idle MongoDB connection', err, { connectionId: id });
      }
    }
  }
}

const connectionManager = new MongoConnectionManager();

process.on('beforeExit', () => {
  void connectionManager.disconnectAll();
});

let cleanupTimer: NodeJS.Timeout | undefined;
if (process.env.NODE_ENV !== 'test') {
  cleanupTimer = setInterval(() => void connectionManager.cleanup(), 5 * 60 * 1000);
}

export const stopMongoCleanup = () => {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = undefined;
  }
};

export const mongoTools = [
  {
    name: 'mongo',
    description:
      'MongoDB operations. Actions: connect, find, insert, update, delete, countDocuments, aggregate, createIndex, listCollections, listDatabases, disconnect. ' +
      'Read-only by default: insert, update, delete, createIndex and an aggregate with $out/$merge need allowWrite: true.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['connect', 'find', 'insert', 'update', 'delete', 'countDocuments', 'aggregate', 'createIndex', 'listCollections', 'listDatabases', 'disconnect'],
          description: 'Operation to perform',
        },
        connectionString: { type: 'string', description: 'MongoDB connection string (connect action)' },
        connectionId: { type: 'string', description: 'Connection ID (all actions except connect)' },
        database: { type: 'string', description: 'Database name' },
        collection: { type: 'string', description: 'Collection name' },
        query: { type: 'object', description: 'MongoDB query filter (find/countDocuments)' },
        limit: { type: 'number', description: 'Maximum number of documents (find, default: 100)' },
        documents: {
          type: 'array',
          items: { type: 'object' },
          description: 'Documents to insert. Single-element array calls insertOne (insert action).',
        },
        filter: { type: 'object', description: 'Filter for update/delete operations' },
        update: { type: 'object', description: 'Update operation ($set, $inc, etc.) (update action)' },
        many: { type: 'boolean', description: 'If true, updates/deletes all matching documents (default: false)' },
        pipeline: {
          type: 'array',
          items: { type: 'object' },
          description: 'Aggregation pipeline stages (aggregate action)',
        },
        keys: { type: 'object', description: 'Index fields and directions (1 or -1) (createIndex action)' },
        options: { type: 'object', description: 'Index options (unique, sparse, etc.) (createIndex action)' },
        ...ALLOW_WRITE_PROPERTY,
      },
      required: ['action'],
    },
    handler: async (args: unknown) => {
      const { action, allowWrite } = allowWriteSchema
        .extend({
          action: z.enum(['connect', 'find', 'insert', 'update', 'delete', 'countDocuments', 'aggregate', 'createIndex', 'listCollections', 'listDatabases', 'disconnect']),
        })
        .parse(args);

      if (WRITE_ACTIONS.has(action)) assertWriteAllowed(`mongo ${action}`, allowWrite);

      switch (action) {
        case 'connect': {
          const { connectionString } = z
            .object({ connectionString: z.string() })
            .parse(args);

          const connectionId = await connectionManager.connect(connectionString);

          return {
            content: [
              {
                type: 'text',
                text: `✓ MongoDB connection established\n\nConnection ID: ${connectionId}\n\nYou can use this ID in other MongoDB tools.`,
              },
            ],
          };
        }

        case 'find': {
          const {
            connectionId,
            database,
            collection,
            query = {},
            limit = 100,
          } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              query: z.record(z.string(), z.unknown()).optional().default({}),
              limit: z.number().optional().default(100),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          const documents = await coll.find(query).limit(limit).toArray();

          return {
            content: [
              {
                type: 'text',
                text: `✓ ${documents.length} document found\n\n${JSON.stringify(documents, null, 2)}`,
              },
            ],
          };
        }

        case 'insert': {
          const { connectionId, database, collection, documents } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              documents: z.array(z.record(z.string(), z.unknown())),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          if (documents.length === 1) {
            const result = await coll.insertOne(documents[0]);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Document added\n\nInserted ID: ${result.insertedId}\nAcknowledged: ${result.acknowledged}`,
                },
              ],
            };
          } else {
            const result = await coll.insertMany(documents);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ ${result.insertedCount} document added\n\nInserted IDs: ${Object.values(result.insertedIds).join(', ')}`,
                },
              ],
            };
          }
        }

        case 'update': {
          const { connectionId, database, collection, filter, update, many } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              filter: z.record(z.string(), z.unknown()),
              update: z.record(z.string(), z.unknown()),
              many: z.boolean().optional().default(false),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          if (many) {
            const result = await coll.updateMany(filter, update);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ ${result.modifiedCount} document updated\n\nMatched: ${result.matchedCount}\nModified: ${result.modifiedCount}`,
                },
              ],
            };
          } else {
            const result = await coll.updateOne(filter, update);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Document updated\n\nMatched: ${result.matchedCount}\nModified: ${result.modifiedCount}\nAcknowledged: ${result.acknowledged}`,
                },
              ],
            };
          }
        }

        case 'delete': {
          const { connectionId, database, collection, filter, many } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              filter: z.record(z.string(), z.unknown()),
              many: z.boolean().optional().default(false),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          if (many) {
            const result = await coll.deleteMany(filter);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ ${result.deletedCount} document was deleted\n\nDeleted: ${result.deletedCount}`,
                },
              ],
            };
          } else {
            const result = await coll.deleteOne(filter);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Document deleted\n\nDeleted: ${result.deletedCount}\nAcknowledged: ${result.acknowledged}`,
                },
              ],
            };
          }
        }

        case 'countDocuments': {
          const {
            connectionId,
            database,
            collection,
            filter = {},
          } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              filter: z.record(z.string(), z.unknown()).optional().default({}),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          const count = await coll.countDocuments(filter);

          return {
            content: [
              {
                type: 'text',
                text: `✓ ${count} document(s) match the filter`,
              },
            ],
          };
        }

        case 'aggregate': {
          const { connectionId, database, collection, pipeline } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              pipeline: z.array(z.record(z.string(), z.unknown())),
            })
            .parse(args);

          const pipelineWrite = findPipelineWrite(pipeline);
          if (pipelineWrite) assertWriteAllowed(`mongo aggregate ${pipelineWrite}`, allowWrite);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          const results = await coll.aggregate(pipeline).toArray();

          return {
            content: [
              {
                type: 'text',
                text: `✓ Aggregation completed\n\n${JSON.stringify(results, null, 2)}`,
              },
            ],
          };
        }

        case 'createIndex': {
          const { connectionId, database, collection, keys, options } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
              collection: z.string(),
              keys: z.record(z.string(), z.union([z.number(), z.string()])),
              options: z.record(z.string(), z.unknown()).optional().default({}),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);
          const coll = db.collection(collection);

          const indexName = await coll.createIndex(
            keys as Parameters<typeof coll.createIndex>[0],
            options,
          );

          return {
            content: [
              {
                type: 'text',
                text: `✓ Index created: ${indexName}`,
              },
            ],
          };
        }

        case 'listCollections': {
          const { connectionId, database } = z
            .object({
              connectionId: z.string(),
              database: z.string(),
            })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const db = client.db(database);

          const collections = await db.listCollections().toArray();

          return {
            content: [
              {
                type: 'text',
                text: `✓ ${collections.length} collection(s) found\n\n${collections.map((c) => `• ${c.name}`).join('\n')}`,
              },
            ],
          };
        }

        case 'listDatabases': {
          const { connectionId } = z
            .object({ connectionId: z.string() })
            .parse(args);

          const client = connectionManager.getClient(connectionId);
          const result = await client.db().admin().listDatabases();

          return {
            content: [
              {
                type: 'text',
                text: `✓ ${result.databases.length} database(s) found\n\n${result.databases.map((db) => `• ${db.name} (${db.sizeOnDisk ? (db.sizeOnDisk / 1024 / 1024).toFixed(2) : '0.00'} MB)`).join('\n')}`,
              },
            ],
          };
        }

        case 'disconnect': {
          const { connectionId } = z
            .object({ connectionId: z.string() })
            .parse(args);

          await connectionManager.disconnect(connectionId);

          return {
            content: [
              {
                type: 'text',
                text: `✓ MongoDB connection closed: ${connectionId}`,
              },
            ],
          };
        }
      }
    },
  },
];
