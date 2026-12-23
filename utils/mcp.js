import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const schemaResourcePattern = /^entu:\/\/([^/]+)\/schema$/

// MCP Apps view that clients supporting the extension render under every write - the change card in assets/mcp/change.html
const changeViewUri = 'ui://entu/change.html'
const changeViewMimeType = 'text/html;profile=mcp-app'

// Languages the change view has texts for - the model passes the conversation's, since the host only knows its own interface language
const viewLanguages = ['en', 'et']

// Readable tool names MCP clients show in tool lists and permission prompts - MCP-only, so they stay out of the shared AI definitions
const toolTitles = {
  get_entity_type: 'Get entity type',
  search_entities: 'Search entities',
  get_entity: 'Get entity',
  get_entity_history: 'Get entity history',
  get_file_url: 'Get file link',
  create_entity_type: 'Create entity type',
  create_property_definition: 'Create property definition',
  create_entity: 'Create entity',
  update_entity: 'Change entity',
  add_file: 'Add file',
  delete_entity: 'Delete entity',
  delete_property: 'Delete property value',
  change_entities: 'Make several changes'
}

// Hints for MCP clients - every write is marked destructive, creates included, so clients ask before each call instead of auto-approving
const readAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
const repeatableWriteAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
const deleteAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
const writeAnnotations = {
  create_entity_type: repeatableWriteAnnotations,
  create_property_definition: repeatableWriteAnnotations,
  create_entity: repeatableWriteAnnotations,
  update_entity: repeatableWriteAnnotations,
  add_file: repeatableWriteAnnotations,
  delete_entity: deleteAnnotations,
  delete_property: deleteAnnotations,
  change_entities: repeatableWriteAnnotations
}

// Serves one MCP request - POST /mcp/<db> reaches that database, POST /mcp the databases the token was given at sign-in
export async function mcpHandleRequest (event) {
  const account = formatDatabaseName(event.context.params?.db)

  let accounts

  try {
    accounts = mcpAccounts(event, account)
  }
  catch (e) {
    // Point rejected clients at the protected resource metadata so they can start the OAuth flow (RFC 9728)
    if (e.statusCode === 401) {
      const metadataPath = account ? `/.well-known/oauth-protected-resource/${account}` : '/.well-known/oauth-protected-resource'

      setResponseHeader(event, 'www-authenticate', `Bearer resource_metadata="${oauthBaseUrl(event)}${metadataPath}"`)
    }

    throw e
  }

  const server = await createMcpServer(event, accounts)

  // Stateless - each request carries its own credentials, so any API replica can serve any request
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })

  await server.connect(transport)

  try {
    return await transport.handleRequest(event.req)
  }
  finally {
    await server.close()
  }
}

// The databases this request's tools may name - the one in the URL, where the token is optional as on the REST API, or every database in the token
function mcpAccounts (event, account) {
  const { token } = authReadToken(event)

  if (account) {
    return [account]
  }

  const accounts = Object.keys(token?.accounts || {}).toSorted()

  if (accounts.length === 0) {
    throw createError({ statusCode: 401, statusMessage: 'Sign in to connect databases' })
  }

  return accounts
}

// The databases where the token names a user - only there are write tools offered, so anonymous connections stay read-only
function mcpWritableAccounts (event, accounts) {
  const { token } = authReadToken(event)

  return accounts.filter((account) => token?.accounts?.[account])
}

// The Entu context for one call, as the calling user in the database it names - never through withSupportAccess, so support access never reaches MCP
async function databaseContext (event, accounts, account) {
  if (!accounts.includes(account)) {
    throw createError({ statusCode: 400, statusMessage: `Unknown database ${account} - use one of ${accounts.join(', ')}` })
  }

  return { ...authReadToken(event, account), account, db: await connectDb(account) }
}

// Creates an MCP server for one request - every tool and resource runs as the calling user in the database the call names
async function createMcpServer (event, accounts) {
  const { appUrl, commitHash } = useRuntimeConfig()

  // Clients that support server metadata (MCP serverInfo) show this title, description, website and the Entu logo from the webapp next to the connector
  const server = new Server({
    name: 'entu',
    title: 'Entu',
    description: 'Read and change your Entu databases - search entities, read their properties, history and files, create, change or delete entities and upload files, with your own rights.',
    websiteUrl: 'https://entu.ee',
    version: commitHash || 'dev',
    icons: [
      { src: `${appUrl}/logo.svg`, mimeType: 'image/svg+xml' },
      { src: `${appUrl}/logo.png`, mimeType: 'image/png' }
    ]
  }, {
    capabilities: { resources: {}, tools: {} },
    instructions: (await aiPrompt('mcp')).replaceAll('{{entityUrl}}', () => `${appUrl}/{db}`)
  })

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolDefinitions(accounts, mcpWritableAccounts(event, accounts)) }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // Tool failures are returned to the model rather than thrown, so it can correct itself instead of losing the turn
    try {
      const { db, language, ...args } = request.params.arguments || {}
      const { result, view } = await executeTool(await databaseContext(event, accounts, db), request.params.name, args)
      const content = [{ type: 'text', text: JSON.stringify(result) }]

      if (!view) {
        return { content }
      }

      // Writes also return structuredContent, which the change view renders in the conversation's language when the model names it
      return { content, structuredContent: { ...view, language: viewLanguages.includes(language) ? language : undefined } }
    }
    catch (e) {
      return {
        content: [{ type: 'text', text: e.statusMessage || 'Tool failed' }],
        isError: true
      }
    }
  })

  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: accounts.map((account) => ({
      uri: `entu://${account}/schema`,
      name: `${account} schema`,
      title: `${account} schema`,
      description: `Entity types and their property definitions in the ${account} database`,
      mimeType: 'text/markdown'
    }))
  }))

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri === changeViewUri) {
      return {
        contents: [{
          uri: changeViewUri,
          mimeType: changeViewMimeType,
          text: await useStorage('assets:server').getItem('mcp/change.html'),
          // No csp entry - the view loads nothing external and opens links through the host
          _meta: { ui: { prefersBorder: true } }
        }]
      }
    }

    const account = request.params.uri.match(schemaResourcePattern)?.at(1)

    if (!account) {
      throw createError({ statusCode: 404, statusMessage: `Unknown resource ${request.params.uri}` })
    }

    return {
      contents: [{
        uri: request.params.uri,
        mimeType: 'text/markdown',
        text: await aiRenderConfiguration(await databaseContext(event, accounts, account))
      }]
    }
  })

  return server
}

// Tools from the shared AI definitions, MCP-only ones included and create_entity swapped for its file-taking form, with a required `db` argument - read tools for every database, write tools only for those with a signed-in user
function toolDefinitions (accounts, writableAccounts) {
  return [...aiToolDefinitions, ...aiMcpToolDefinitions]
    .map((tool) => tool.function.name === aiMcpCreateEntityDefinition.function.name ? aiMcpCreateEntityDefinition : tool)
    .filter((tool) => aiReadToolNames.includes(tool.function.name) || writableAccounts.length > 0)
    .map((tool) => {
      const isRead = aiReadToolNames.includes(tool.function.name)

      return {
        name: tool.function.name,
        title: toolTitles[tool.function.name],
        // Clients may load tools one at a time, so each single write names the bulk tool itself
        description: aiBulkOperationTypes.includes(tool.function.name)
          ? `${tool.function.description} Only for a single change - for two or more in a row, except ones with files, you MUST use change_entities, so the user gets one widget instead of many.`
          : tool.function.description,
        inputSchema: {
          ...tool.function.parameters,
          properties: {
            db: isRead
              ? { type: 'string', enum: accounts, description: 'Database to read' }
              : { type: 'string', enum: writableAccounts, description: 'Database to change' },
            ...tool.function.parameters.properties,
            ...(isRead ? {} : { language: { type: 'string', enum: viewLanguages, description: 'Language you are talking to the user in - the change card shown to them uses it' } })
          },
          required: ['db', ...(tool.function.parameters.required || [])]
        },
        annotations: isRead ? readAnnotations : writeAnnotations[tool.function.name],
        // Both the current and the deprecated MCP Apps key, as the official SDK writes them
        ...(isRead ? {} : { _meta: { ui: { resourceUri: changeViewUri }, 'ui/resourceUri': changeViewUri } })
      }
    })
}

// Executes a tool as the calling user and returns its result for the model, for writes with the change view's data - writes run at once, since the client confirms every call
async function executeTool (entu, name, args) {
  if (aiReadToolNames.includes(name)) {
    return { result: await aiExecuteReadTool(entu, name, args) }
  }

  if (!writeAnnotations[name]) {
    throw createError({ statusCode: 400, statusMessage: `Unknown tool ${name}` })
  }

  if (!entu.user) {
    throw createError({ statusCode: 403, statusMessage: 'Sign in to change data' })
  }

  if (name === 'change_entities') {
    return await executeBulkChange(entu, args.operations)
  }

  const operations = [{ op: name, params: args }]

  aiValidateOperations(operations, { files: true })

  const { writes, error } = await executeWrites(entu, operations)

  if (error) {
    throw createError({ statusCode: error.statusCode, statusMessage: error.statusMessage })
  }

  const result = { database: entu.account, ...writes.at(0) }

  return { result, view: result }
}

// Runs a change_entities call - the model gets only ids, names and drawn counters, the view every old and new value
async function executeBulkChange (entu, operations) {
  aiValidateOperations(operations, { max: aiBulkOperationLimit })

  // The shared validator also accepts add_file, which has no place in a bulk change
  const refused = operations.find((operation) => !aiBulkOperationTypes.includes(operation.op))

  if (refused) {
    throw createError({ statusCode: 400, statusMessage: `${refused.op} can't be used in change_entities - call it on its own` })
  }

  // The approval prompt shows the params, so a database named there must be the one that changes
  if (operations.some((operation) => operation.params.db !== undefined && operation.params.db !== entu.account)) {
    throw createError({ statusCode: 400, statusMessage: `All operations change ${entu.account} - use a separate call for another database` })
  }

  const { writes, error } = await executeWrites(entu, operations)

  // A refused operation wrote nothing, but one that broke on the server can have stored its values before it did
  const isRefused = error?.statusCode < 500
  const message = isRefused ? error.statusMessage : `${error?.statusMessage} - this change may still have been saved, check before repeating it`

  if (error && writes.length === 0) {
    throw createError({ statusCode: error.statusCode, statusMessage: `${isRefused ? 'Nothing was saved, operation' : 'Operation'} 1 failed: ${message}` })
  }

  // A run that stopped halfway is a result, not a failure, so both the model and the user see what was saved
  const summary = {
    database: entu.account,
    total: operations.length,
    completed: writes.length,
    error: error ? { operation: error.index + 1, message } : undefined
  }

  return {
    result: {
      ...summary,
      results: writes.map((write, index) => ({
        operation: index + 1,
        action: write.action,
        _id: write._id,
        name: write.name,
        counters: drawnCounters(operations.at(index), write)
      }))
    },
    view: { ...summary, writes }
  }
}

// The values a write's counter properties drew, or undefined when it has none
function drawnCounters (operation, write) {
  // Only these operations have validated properties - the others can carry anything under that name
  if (operation.op !== 'create_entity' && operation.op !== 'update_entity') return

  const types = new Set(operation.params.properties.filter((property) => property.counter !== undefined).map((property) => property.type))

  if (types.size === 0) return

  return write.changes.filter((change) => types.has(change.property)).map((change) => ({ property: change.property, value: change.new }))
}

// Executes validated operations and describes each finished one - its entity, labels and every value written or removed
async function executeWrites (entu, operations) {
  // Read before writing, but report only the operations that succeeded - their rights checks are what entitle the caller to see this
  const before = await Promise.all(operations.map((operation) => readBeforeWrite(entu, operation.op, operation.params)))
  const { results, error } = await aiExecuteOperations(entu, operations)

  const entityIds = results.map((result, index) => result._id ?? before.at(index).entityId)

  // Entities gone by the end of the run, with what they were - also for the changes made to them earlier in it
  const deleted = new Map(results.map((result, index) => [entityIds.at(index), before.at(index).entity]).filter((_, index) => results.at(index).op === 'delete_entity'))

  // The changes are already saved here, so a failed lookup only leaves names out instead of failing the call
  const entities = await Promise.all(entityIds.map((entityId) => deleted.has(entityId) ? deleted.get(entityId) : entitySummary(entu, entityId).catch(() => {})))
  const labels = await typeLabels(entu, entities.map((entity) => entity?.typeId).filter(Boolean)).catch(() => new Map())

  const writes = results.map((result, index) => {
    const operation = resolveTempIds(operations.at(index), operations, results)
    const entity = entities.at(index)
    const entityId = entityIds.at(index)
    const { type: typeLabel, properties } = labels.get(entity?.typeId?.toString()) || { properties: new Map() }

    return {
      action: writeAction(result.op),
      _id: entityId,
      type: entity?.type,
      typeLabel,
      name: entity?.name,
      description: aiDescribeOperation(operation),
      changes: sortChanges(writeChanges(result.op, operation.params, before.at(index).values, result.counters), properties),
      url: entityId && !deleted.has(entityId) ? `${useRuntimeConfig().appUrl}/${entu.account}/${entityId}` : undefined,
      upload: result.upload,
      uploads: result.uploads
    }
  })

  return { writes, error }
}

// An executed operation with its tempIds replaced for display - by the name of a type created in the same run, otherwise by the entity id
function resolveTempIds (operation, operations, results) {
  const { params } = operation

  switch (operation.op) {
    case 'create_property_definition':
      return { ...operation, params: { ...params, entityType: tempIdTypeName(params.entityType, operations, results) } }
    case 'create_entity':
    case 'update_entity':
      return {
        ...operation,
        params: {
          ...params,
          _id: tempIdEntity(params._id, results),
          type: tempIdTypeName(params.type, operations, results),
          parent: tempIdEntity(params.parent, results),
          properties: params.properties.map((property) => property.reference === undefined ? property : { ...property, reference: tempIdEntity(property.reference, results) })
        }
      }
    default:
      return operation
  }
}

// The entity id a tempId stands for, or the value itself when it is not one
function tempIdEntity (value, results) {
  return results.find((result) => result.tempId === value)?._id ?? value
}

// The name of the type a tempId stands for, its entity id when that operation named none, or the value itself when it is not a tempId
function tempIdTypeName (value, operations, results) {
  const index = results.findIndex((result) => result.tempId === value)

  return operations[index]?.params.name ?? tempIdEntity(value, results)
}

// Labels of the given entity types keyed by type id, each type read once however many entities share it
async function typeLabels (entu, typeIds) {
  const uniqueIds = new Map(typeIds.map((typeId) => [typeId.toString(), typeId]))

  return new Map(await Promise.all([...uniqueIds].map(async ([key, typeId]) => [key, await definitionLabels(entu, typeId)])))
}

// The entity type's label and its property definitions' labels in every language, as far as the caller may read them - the change view shows these instead of names
async function definitionLabels (entu, typeId) {
  const [typeEntity, propertyEntities] = await Promise.all([
    entu.db.collection('entity').findOne({ _id: typeId, access: accessFilter(entu) }, { projection: { _id: false, 'private.label': true } }),
    entu.db.collection('entity').find({
      'private._parent.reference': typeId,
      'private._type.string': 'property',
      access: accessFilter(entu)
    }, {
      projection: { _id: false, 'private.name.string': true, 'private.label': true, 'private.ordinal.number': true }
    }).toArray()
  ])

  return {
    type: labelValues(typeEntity?.private?.label),
    properties: new Map(propertyEntities.map((property) => [property.private?.name?.at(0)?.string, {
      label: labelValues(property.private?.label),
      ordinal: property.private?.ordinal?.at(0)?.number
    }]))
  }
}

// Adds each change's property label and orders them like the webapp's edit form - by definition ordinal (missing last), then name, keeping a property's values together
function sortChanges (changes, definitions) {
  if (!changes) return

  return changes
    .map((change) => ({ ...change, label: definitions.get(change.property)?.label }))
    .toSorted((a, b) => definitionOrdinal(definitions, a.property) - definitionOrdinal(definitions, b.property) || a.property.localeCompare(b.property))
}

// A property definition's ordinal, or last when it has none or the caller can't read the definition
function definitionOrdinal (definitions, property) {
  return definitions.get(property)?.ordinal ?? Number.MAX_SAFE_INTEGER
}

// Reduces label values to { string, language } pairs, or undefined when there are none
function labelValues (values) {
  const labels = values?.filter((value) => value.string).map((value) => ({ string: value.string, language: value.language }))

  return labels?.length ? labels : undefined
}

// What a write did to its entity, for the change view's header
function writeAction (name) {
  if (name.startsWith('create_')) {
    return 'created'
  }
  if (name === 'delete_entity') {
    return 'deleted'
  }

  return 'changed'
}

// Collects what the write will replace or remove while it still exists - the deleted entity, or the old values by id
async function readBeforeWrite (entu, name, args) {
  switch (name) {
    case 'update_entity': {
      const valueIds = args.properties.filter((property) => property.valueId).map((property) => getObjectId(property.valueId))

      // Matched by value id alone, as the entity can be a tempId here - the write itself refuses values of another entity
      return { values: await propertyRecords(entu, { _id: { $in: valueIds } }) }
    }
    case 'add_file':
      return args.valueId ? { values: await propertyRecords(entu, { _id: getObjectId(args.valueId), entity: getObjectId(args._id) }) } : {}
    case 'delete_entity':
      return { entityId: args._id, entity: await entitySummary(entu, args._id) }
    case 'delete_property': {
      const values = await propertyRecords(entu, { _id: getObjectId(args._id) })

      return { entityId: values.get(args._id)?.entity?.toString(), values }
    }
    default:
      return {}
  }
}

// Live property records matching the filter, keyed by their id
async function propertyRecords (entu, filter) {
  const records = await entu.db.collection('property').find({ ...filter, deleted: { $exists: false } }, {
    projection: { entity: true, type: true, language: true, string: true, number: true, boolean: true, reference: true, date: true, datetime: true, filename: true }
  }).toArray()

  return new Map(records.map((record) => [record._id.toString(), record]))
}

// An entity's type and name, so the user sees what a write touched instead of a bare id - typeId stays server-side for the label lookup
async function entitySummary (entu, entityId) {
  if (!entityId) return

  const entity = await entu.db.collection('entity').findOne({ _id: getObjectId(entityId) }, {
    projection: { _id: false, 'private._type': true, 'private.name.string': true }
  })

  return {
    typeId: entity?.private?._type?.at(0)?.reference,
    type: entity?.private?._type?.at(0)?.string,
    name: entity?.private?.name?.at(0)?.string
  }
}

// One line per written or removed value - old is the value replaced or deleted, new the value written, for a counter the value it drew
function writeChanges (name, args, values, counters) {
  if (name === 'delete_property') {
    const record = values?.get(args._id)

    return record ? [{ property: record.type, language: record.language, old: plainValue(record) }] : undefined
  }

  if (name === 'add_file') {
    return [{ property: args.type, old: args.valueId ? plainValue(values?.get(args.valueId)) : undefined, new: args.filename }]
  }

  if (name !== 'create_entity' && name !== 'update_entity') return

  return args.properties.map((property, index) => ({
    property: property.type,
    language: property.language,
    old: property.valueId ? plainValue(values?.get(property.valueId)) : undefined,
    new: counters?.at(index) ?? plainValue(property)
  }))
}

// The bare value of a property record or a tool property argument
function plainValue (value) {
  if (!value) return
  if (value.reference) {
    return value.reference.toString()
  }

  return value.string ?? value.number ?? value.boolean ?? value.date ?? value.datetime ?? value.filename
}
