const operationTypes = ['create_entity_type', 'create_property_definition', 'create_entity', 'update_entity', 'add_file', 'delete_entity', 'delete_property']
const deleteOperationTypes = ['delete_entity', 'delete_property']
const namePattern = /^[a-z][a-z0-9_]*$/
const tempIdPattern = /^\$[1-9]\d*$/
const propertyValueFields = ['string', 'number', 'boolean', 'reference', 'date', 'datetime', 'counter']
const fileValueFields = ['filename', 'filesize', 'filetype']

// How long an add_file upload URL stays valid - long enough for the user to approve the upload step
const fileUploadSeconds = 600

// Validates a proposed operations array — throws createError 400 on any violation. files lets create_entity carry file values, for callers that can send the bytes afterwards; max is the most operations the caller takes at once
export function aiValidateOperations (operations, { files = false, max = 25 } = {}) {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > max) {
    throw createError({
      statusCode: 400,
      statusMessage: `Operations must be an array of 1 to ${max} items`
    })
  }

  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i]

    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      throw createError({
        statusCode: 400,
        statusMessage: `Operation ${i} must be an object`
      })
    }

    if (!operationTypes.includes(operation.op)) {
      throw createError({
        statusCode: 400,
        statusMessage: `Operation ${i} has unknown op`
      })
    }

    const params = operation.params

    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw createError({
        statusCode: 400,
        statusMessage: `Operation ${i} must have params object`
      })
    }

    switch (operation.op) {
      case 'create_entity_type':
        validateCreateEntityType(params, i)
        break
      case 'create_property_definition':
        validateCreatePropertyDefinition(params, i, operations)
        break
      case 'create_entity':
        validateCreateEntity(params, i, operations, files)
        break
      case 'update_entity':
        validateUpdateEntity(params, i, operations)
        break
      case 'add_file':
        validateAddFile(params, i, operations)
        break
      case 'delete_entity':
      case 'delete_property':
        validateDeleteTarget(params, i)
        break
    }
  }
}

// Returns a deterministic English description of a single operation for the confirmation UI
export function aiDescribeOperation (operation) {
  const params = operation.params

  switch (operation.op) {
    case 'create_entity_type':
      return `Create entity type "${params.name}" labeled "${describeMultilingualText(params.label)}"`
    case 'create_property_definition': {
      const flags = []

      if (params.mandatory) {
        flags.push('mandatory')
      }
      if (params.multilingual) {
        flags.push('multilingual')
      }
      if (params.list) {
        flags.push('list')
      }
      if (params.readonly) {
        flags.push('readonly')
      }
      if (params.formula) {
        flags.push(`formula: ${params.formula}`)
      }

      const suffix = flags.length > 0 ? ` (${flags.join(', ')})` : ''

      return `Create ${params.type} property definition "${params.name}" on type "${params.entityType}"${suffix}`
    }
    case 'create_entity': {
      const parent = params.parent ? ` under parent ${params.parent}` : ''
      const values = describePropertyValues(params.properties)

      return `Create a new ${params.type} entity${parent}${values ? ` with ${values}` : ''}`
    }
    case 'update_entity':
      return `Update entity ${params._id}: ${describePropertyValues(params.properties)}`
    case 'add_file':
      return `${params.valueId ? 'Replace' : 'Add'} file "${params.filename}" in ${params.type} on entity ${params._id}`
    case 'delete_entity':
      return `Delete entity ${params._id}`
    case 'delete_property':
      return `Delete property value ${params._id}`
    default:
      return `Unknown operation ${operation.op}`
  }
}

// Renders a multilingual text param (array of { string, language }, or a plain legacy string) for the human-readable description
function describeMultilingualText (value) {
  if (typeof value === 'string') {
    return value
  }

  return value?.map((item) => item.language ? `${item.string} (${item.language})` : item.string).join(', ')
}

// Renders operation property values as "name: value" pairs for the human-readable description
function describePropertyValues (properties) {
  if (!Array.isArray(properties) || properties.length === 0) {
    return ''
  }

  return properties.map((property) => {
    const value = property.string ?? property.number ?? property.boolean ?? property.reference ?? property.date ?? property.datetime ?? property.filename ?? (property.counter === undefined ? undefined : 'next counter value')
    const language = property.language ? ` (${property.language})` : ''
    const action = property.valueId ? 'change ' : ''

    return `${action}${property.type}${language}: ${value}`
  }).join(', ')
}

// Executes validated operations sequentially, resolving tempIds. Stops on first failure and returns partial results.
export async function aiExecuteOperations (entu, operations) {
  const tempIdMap = new Map()
  const results = []

  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i]
    const tempId = `$${i + 1}`

    try {
      const { _id, upload, uploads, counters } = await executeOperation(entu, operation, tempIdMap)

      if (_id) {
        tempIdMap.set(tempId, _id)
      }

      results.push({
        tempId,
        _id: _id?.toString(),
        op: operation.op,
        ...(upload ? { upload } : {}),
        ...(uploads?.length ? { uploads } : {}),
        ...(counters?.some((value) => value !== undefined) ? { counters } : {})
      })
    }
    catch (error) {
      return {
        results,
        error: {
          index: i,
          statusCode: error.statusCode || 500,
          statusMessage: error.statusMessage || 'Operation failed'
        }
      }
    }
  }

  return { results }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

// Reserved type-definition names - the platform's base types, whose type definitions the AI must never create or change
const reservedTypeNames = ['database', 'entity', 'menu', 'plugin', 'property']

// Throws when a type name refers to a reserved base type
function rejectReservedTypeName (value, index) {
  if (reservedTypeNames.includes(value)) {
    throw operationError(index, `Entity type ${value} is reserved and can't be created or changed`)
  }
}

// Throws when creating a type definition (an entity of type "entity") with a reserved name
function rejectReservedTypeCreation (params, index) {
  if (params.type !== 'entity') return

  const name = params.properties?.find((property) => property?.type === 'name')?.string

  if (reservedTypeNames.includes(name)) {
    throw operationError(index, `Entity type ${name} is reserved and can't be created`)
  }
}

// Builds a 400 error pointing at the failing operation index
function operationError (index, message) {
  return createError({
    statusCode: 400,
    statusMessage: `Operation ${index}: ${message}`
  })
}

// Validates an optional/required string param against length and pattern limits
function validateString (value, field, index, { required = false, max = 1000, pattern } = {}) {
  if (value === undefined) {
    if (required) {
      throw operationError(index, `${field} is required`)
    }

    return
  }

  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw operationError(index, `${field} must be a string of 1 to ${max} characters`)
  }

  if (pattern && !pattern.test(value)) {
    throw operationError(index, `${field} has invalid format`)
  }
}

// Validates an optional/required multilingual text param - an array of { string, language } items (a plain string is accepted for backward compatibility)
function validateMultilingualText (value, field, index, { required = false, max = 1000 } = {}) {
  if (value === undefined) {
    if (required) {
      throw operationError(index, `${field} is required`)
    }

    return
  }

  if (typeof value === 'string') {
    validateString(value, field, index, { max })

    return
  }

  if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
    throw operationError(index, `${field} must be an array of 1 to 10 values`)
  }

  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw operationError(index, `${field} values must be objects`)
    }

    if (typeof item.string !== 'string' || item.string.length === 0 || item.string.length > max) {
      throw operationError(index, `${field} values must have a string of 1 to ${max} characters`)
    }

    if (item.language !== undefined && (typeof item.language !== 'string' || !/^[a-z]{2}$/.test(item.language))) {
      throw operationError(index, `${field} language must be a two-letter code`)
    }
  }
}

// Validates an optional boolean param
function validateBoolean (value, field, index) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw operationError(index, `${field} must be a boolean`)
  }
}

// Validates an optional finite number param
function validateNumber (value, field, index) {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw operationError(index, `${field} must be a number`)
  }
}

// Validates a "$n" tempId reference — must point to an earlier, id-producing operation
function validateTempIdRef (value, field, index, operations) {
  const n = Number.parseInt(value.slice(1), 10)

  if (!Number.isInteger(n) || n < 1 || n > index) {
    throw operationError(index, `${field} tempId ${value} must reference an earlier operation`)
  }

  if (deleteOperationTypes.includes(operations[n - 1].op)) {
    throw operationError(index, `${field} tempId ${value} references an operation that does not create or update an entity`)
  }
}

// Validates a field that is either an ObjectId string or a tempId reference
function validateEntityRef (value, field, index, operations) {
  if (typeof value !== 'string') {
    throw operationError(index, `${field} must be a string`)
  }

  if (tempIdPattern.test(value)) {
    validateTempIdRef(value, field, index, operations)

    return
  }

  validateObjectIdString(value, field, index)
}

// Validates a param that must be a MongoDB ObjectId string
function validateObjectIdString (value, field, index) {
  try {
    getObjectId(value)
  }
  catch {
    throw operationError(index, `${field} must be a valid entity id`)
  }
}

// Validates create_entity_type params
function validateCreateEntityType (params, index) {
  validateString(params.name, 'name', index, { required: true, max: 100, pattern: namePattern })
  rejectReservedTypeName(params.name, index)
  validateMultilingualText(params.label, 'label', index, { required: true })
  validateMultilingualText(params.labelPlural, 'labelPlural', index)
  validateMultilingualText(params.description, 'description', index, { max: 5000 })
}

// Validates create_property_definition params
function validateCreatePropertyDefinition (params, index, operations) {
  if (typeof params.entityType !== 'string') {
    throw operationError(index, 'entityType must be a string')
  }

  if (tempIdPattern.test(params.entityType)) {
    validateTempIdRef(params.entityType, 'entityType', index, operations)
  }
  else if (!namePattern.test(params.entityType)) {
    throw operationError(index, 'entityType must be a type name or a tempId')
  }

  validateString(params.name, 'name', index, { required: true, max: 100, pattern: namePattern })

  if (!entityPropertyTypes.includes(params.type)) {
    throw operationError(index, `type must be one of ${entityPropertyTypes.join(', ')}`)
  }

  validateMultilingualText(params.label, 'label', index)
  validateMultilingualText(params.description, 'description', index, { max: 5000 })
  validateMultilingualText(params.group, 'group', index)
  validateBoolean(params.mandatory, 'mandatory', index)
  validateBoolean(params.multilingual, 'multilingual', index)
  validateBoolean(params.list, 'list', index)
  validateBoolean(params.readonly, 'readonly', index)
  validateBoolean(params.search, 'search', index)
  validateString(params.formula, 'formula', index, { max: 5000 })
  validateNumber(params.ordinal, 'ordinal', index)
  validateNumber(params.decimals, 'decimals', index)
  validateString(params.default, 'default', index)
  validateString(params.referenceQuery, 'referenceQuery', index)

  if (params.set !== undefined) {
    if (!Array.isArray(params.set) || params.set.length === 0 || params.set.length > 100) {
      throw operationError(index, 'set must be an array of 1 to 100 strings')
    }

    for (const value of params.set) {
      if (typeof value !== 'string' || value.length === 0 || value.length > 1000) {
        throw operationError(index, 'set values must be strings of 1 to 1000 characters')
      }
    }
  }
}

// Validates create_entity params
function validateCreateEntity (params, index, operations, files) {
  if (typeof params.type !== 'string') {
    throw operationError(index, 'type must be a string')
  }

  if (tempIdPattern.test(params.type)) {
    validateTempIdRef(params.type, 'type', index, operations)
  }
  else if (!namePattern.test(params.type)) {
    throw operationError(index, 'type must be a type name or a tempId')
  }
  else if (params.type === 'database') {
    throw operationError(index, 'Entities of type database can\'t be created')
  }

  if (params.parent !== undefined) {
    validateEntityRef(params.parent, 'parent', index, operations)
  }

  validateProperties(params.properties, index, operations, { allowEmpty: true, files })

  rejectReservedTypeCreation(params, index)
}

// Validates update_entity params
function validateUpdateEntity (params, index, operations) {
  validateEntityRef(params._id, '_id', index, operations)
  validateProperties(params.properties, index, operations, { allowEmpty: false })
}

// Validates add_file params - the file's metadata only, since its bytes go straight to the signed upload URL
function validateAddFile (params, index, operations) {
  validateEntityRef(params._id, '_id', index, operations)
  validateString(params.type, 'type', index, { required: true, max: 100, pattern: namePattern })
  validateFileFields(params, '', index)

  if (params.valueId !== undefined) {
    validateObjectIdString(params.valueId, 'valueId', index)
  }
}

// Validates a file value's name, size and type - prefix names the property in messages
function validateFileFields (value, prefix, index) {
  validateString(value.filename, `${prefix}filename`, index, { required: true, max: 255 })
  validateString(value.filetype, `${prefix}filetype`, index, { required: true, max: 255, pattern: /^[\w.+-]+\/[\w.+-]+$/ })

  if (!Number.isInteger(value.filesize) || value.filesize < 1) {
    throw operationError(index, `${prefix}filesize must be a positive whole number of bytes`)
  }
}

// Validates delete_entity and delete_property params - a real id, never a tempId
function validateDeleteTarget (params, index) {
  if (typeof params._id !== 'string') {
    throw operationError(index, '_id must be a string')
  }

  validateObjectIdString(params._id, '_id', index)
}

// Validates a properties array of a create_entity/update_entity operation - file values only when files is set
function validateProperties (properties, index, operations, { allowEmpty, files = false }) {
  if (!Array.isArray(properties) || properties.length > 100 || (!allowEmpty && properties.length === 0)) {
    throw operationError(index, `properties must be an array of ${allowEmpty ? 0 : 1} to 100 items`)
  }

  for (const property of properties) {
    if (!property || typeof property !== 'object' || Array.isArray(property)) {
      throw operationError(index, 'each property must be an object')
    }

    // _parent is the one system property written here, always as a single-language reference
    if (property.type === '_parent') {
      if (property.reference === undefined || property.language !== undefined) {
        throw operationError(index, 'property _parent takes only a reference')
      }
    }
    else {
      validateString(property.type, 'property type', index, { required: true, max: 100, pattern: namePattern })
    }

    if (property.valueId !== undefined) {
      validateObjectIdString(property.valueId, `property ${property.type} valueId`, index)
    }

    const valueFields = propertyValueFields.filter((field) => property[field] !== undefined)
    const isFile = fileValueFields.some((field) => property[field] !== undefined)

    if (isFile) {
      validateFileValue(property, valueFields, index, files)

      continue
    }

    if (valueFields.length !== 1) {
      throw operationError(index, `property ${property.type} must have exactly one value of ${propertyValueFields.join(', ')}`)
    }

    const field = valueFields.at(0)
    const value = property[field]

    switch (field) {
      case 'string':
        if (typeof value !== 'string' || value.length === 0 || value.length > 100000) {
          throw operationError(index, `property ${property.type} string value is invalid`)
        }
        break
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw operationError(index, `property ${property.type} number value is invalid`)
        }
        break
      case 'boolean':
        if (typeof value !== 'boolean') {
          throw operationError(index, `property ${property.type} boolean value is invalid`)
        }
        break
      case 'reference':
        validateEntityRef(value, `property ${property.type} reference`, index, operations)
        break
      case 'counter':
        if (value !== true && !(Number.isInteger(value) && value > 0 && value <= maxCounterStep)) {
          throw operationError(index, `property ${property.type} counter must be true or a whole step of 1 to ${maxCounterStep}`)
        }
        break
      default: // date, datetime
        if (typeof value !== 'string' || Number.isNaN(new Date(value).getTime())) {
          throw operationError(index, `property ${property.type} ${field} value is invalid`)
        }
    }

    if (property.language !== undefined && (typeof property.language !== 'string' || !/^[a-z]{2}$/.test(property.language))) {
      throw operationError(index, `property ${property.type} language must be a two-letter code`)
    }
  }
}

// Validates a file value of create_entity - its bytes go to the upload URL afterwards, so it is allowed only where the caller can send them
function validateFileValue (property, valueFields, index, files) {
  if (!files) {
    throw operationError(index, `property ${property.type} can't take a file here - link the entity so the user uploads it in Entu`)
  }

  if (property.type === '_parent' || property.valueId !== undefined || property.language !== undefined || valueFields.length > 0) {
    throw operationError(index, `property ${property.type} file value takes only filename, filesize and filetype`)
  }

  validateFileFields(property, `property ${property.type} `, index)
}

// ---------------------------------------------------------------------------
// Execution helpers
// ---------------------------------------------------------------------------

// Executes a single operation and returns the affected entity id (undefined for deletes), the uploads its file values' bytes go to, and the values its counters drew
async function executeOperation (entu, operation, tempIdMap) {
  switch (operation.op) {
    case 'create_entity_type':
      return { _id: await executeCreateEntityType(entu, operation.params) }
    case 'create_property_definition':
      return { _id: await executeCreatePropertyDefinition(entu, operation.params, tempIdMap) }
    case 'create_entity':
      return await executeCreateEntity(entu, operation.params, tempIdMap)
    case 'update_entity':
      return await executeUpdateEntity(entu, operation.params, tempIdMap)
    case 'add_file':
      return await executeAddFile(entu, operation.params, tempIdMap)
    case 'delete_entity':
      return { _id: await executeDeleteEntity(entu, operation.params) }
    case 'delete_property':
      return { _id: await executeDeleteProperty(entu, operation.params) }
  }
}

// Resolves a base definition type ("entity" or "property") to its defining entity id
async function getBaseTypeId (entu, name) {
  const baseType = await entu.db.collection('entity').findOne({
    'private._type.string': 'entity',
    'private.name.string': name
  }, {
    projection: { _id: true }
  })

  if (!baseType) {
    throw createError({
      statusCode: 400,
      statusMessage: `Base type ${name} not found in this account`
    })
  }

  return baseType._id
}

// Resolves an entity type reference — a tempId of an earlier operation or an existing type name readable by the user
async function resolveTypeId (entu, value, tempIdMap) {
  if (tempIdPattern.test(value)) {
    return resolveTempId(value, tempIdMap)
  }

  const typeEntity = await entu.db.collection('entity').findOne({
    'private._type.string': 'entity',
    'private.name.string': value,
    access: accessFilter(entu)
  }, {
    projection: { _id: true }
  })

  if (!typeEntity) {
    throw createError({
      statusCode: 400,
      statusMessage: `Entity type ${value} not found`
    })
  }

  return typeEntity._id
}

// Resolves an entity reference — a tempId of an earlier operation or an ObjectId string
function resolveEntityId (value, tempIdMap) {
  if (tempIdPattern.test(value)) {
    return resolveTempId(value, tempIdMap)
  }

  return getObjectId(value)
}

// Throws when the entity is a system type definition, or a property definition of one
async function rejectSystemTypeDefinition (entu, entityId) {
  const projection = { 'private._type.string': true, 'private._parent.reference': true, 'private.name.string': true, 'private.system': true }
  const entity = await entu.db.collection('entity').findOne({ _id: entityId }, { projection })
  const systemTypeError = createError({
    statusCode: 403,
    statusMessage: 'System type definitions can\'t be changed'
  })

  if (isSystemTypeDefinition(entity)) {
    throw systemTypeError
  }

  if (entity?.private?._type?.at(0)?.string !== 'property') return

  const parentIds = entity.private._parent?.map((x) => x.reference).filter(Boolean) || []

  if (parentIds.length === 0) return

  const parents = await entu.db.collection('entity').find({ _id: { $in: parentIds } }, { projection }).toArray()

  if (parents.some(isSystemTypeDefinition)) {
    throw systemTypeError
  }
}

// Throws when a _parent value would put an entity under a system type definition, which would count as changing that definition
async function rejectSystemTypeParents (entu, properties, tempIdMap) {
  for (const property of properties.filter((value) => value.type === '_parent')) {
    await rejectSystemTypeDefinition(entu, resolveEntityId(property.reference, tempIdMap))
  }
}

// True for a type "entity" entity that carries a system property or has a reserved name
function isSystemTypeDefinition (entity) {
  const isTypeDefinition = entity?.private?._type?.at(0)?.string === 'entity'
  const isSystem = (entity?.private?.system?.length || 0) > 0
  const isReserved = reservedTypeNames.includes(entity?.private?.name?.at(0)?.string)

  return isTypeDefinition && (isSystem || isReserved)
}

// Maps a tempId to the entity id created by an earlier executed operation
function resolveTempId (value, tempIdMap) {
  const _id = tempIdMap.get(value)

  if (!_id) {
    throw createError({
      statusCode: 400,
      statusMessage: `TempId ${value} does not resolve to an entity`
    })
  }

  return _id
}

// Creates a new entity type definition entity
async function executeCreateEntityType (entu, params) {
  const existing = await entu.db.collection('entity').findOne({
    'private._type.string': 'entity',
    'private.name.string': params.name
  }, {
    projection: { _id: true }
  })

  if (existing) {
    throw createError({
      statusCode: 400,
      statusMessage: `Entity type name ${params.name} is not available`
    })
  }

  const properties = await buildOperationProperties({ op: 'create_entity_type', params }, executionResolvers(entu))

  const { _id } = await setEntity(entu, null, properties)

  await triggerWebhooks(entu, _id, 'entity-add-webhook')

  return _id
}

// Creates a new property definition entity under an entity type
async function executeCreatePropertyDefinition (entu, params, tempIdMap) {
  const typeId = await resolveTypeId(entu, params.entityType, tempIdMap)

  await rejectSystemTypeDefinition(entu, typeId)

  const existing = await entu.db.collection('entity').findOne({
    'private._type.string': 'property',
    'private._parent.reference': typeId,
    'private.name.string': params.name
  }, {
    projection: { _id: true }
  })

  if (existing) {
    throw createError({
      statusCode: 400,
      statusMessage: `Property name ${params.name} is not available on entity type ${params.entityType}`
    })
  }

  // typeId is already resolved for the duplicate check above - reuse it instead of resolving twice
  const properties = await buildOperationProperties({ op: 'create_property_definition', params }, { ...executionResolvers(entu), typeId: async () => typeId })

  const { _id } = await setEntity(entu, null, properties)

  await triggerWebhooks(entu, _id, 'entity-add-webhook')

  return _id
}

// Creates a new data entity with the given properties
async function executeCreateEntity (entu, params, tempIdMap) {
  // A child of a system type definition would be one of its property definitions, so it counts as changing it
  if (params.parent !== undefined) {
    await rejectSystemTypeDefinition(entu, resolveEntityId(params.parent, tempIdMap))
  }

  await rejectSystemTypeParents(entu, params.properties, tempIdMap)

  const properties = await buildOperationProperties({ op: 'create_entity', params }, executionResolvers(entu, tempIdMap))
  const hasFiles = params.properties.some((property) => property.filename !== undefined)

  const { _id, properties: written } = await setEntity(entu, null, properties, hasFiles ? { uploadExpiresIn: fileUploadSeconds } : {})

  await triggerWebhooks(entu, _id, 'entity-add-webhook')

  return { _id, ...writtenOutputs(params.properties, written.slice(properties.length - params.properties.length)) }
}

// Pairs each requested value with the record setEntity wrote for it - the uploads file values' bytes go to, and per value the string its counter drew
function writtenOutputs (requested, written) {
  const expires = new Date(Date.now() + fileUploadSeconds * 1000).toISOString()

  const uploads = requested
    .map((property, index) => ({ property, record: written.at(index) }))
    .filter(({ record }) => record?.upload)
    .map(({ property, record }) => ({ property: property.type, filename: property.filename, valueId: record._id.toString(), ...record.upload, expires }))

  const counters = requested.map((property, index) => property.counter === undefined ? undefined : written.at(index)?.string)

  return { uploads, counters }
}

// Adds property values to an existing entity
async function executeUpdateEntity (entu, params, tempIdMap) {
  const entityId = resolveEntityId(params._id, tempIdMap)

  await rejectSystemTypeDefinition(entu, entityId)
  await rejectSystemTypeParents(entu, params.properties, tempIdMap)
  await assertReplaceableValues(entu, entityId, params.properties)

  const properties = await buildOperationProperties({ op: 'update_entity', params }, executionResolvers(entu, tempIdMap))

  const { _id, properties: written } = await setEntity(entu, entityId, properties)

  await triggerWebhooks(entu, _id, 'entity-edit-webhook')

  return { _id, counters: writtenOutputs(params.properties, written).counters }
}

// Adds or replaces a file value and returns the signed upload the caller PUTs the bytes to - valid 10 minutes, as an MCP client asks the user before uploading
async function executeAddFile (entu, params, tempIdMap) {
  const entityId = resolveEntityId(params._id, tempIdMap)

  await rejectSystemTypeDefinition(entu, entityId)
  await assertReplaceableValues(entu, entityId, [params])

  const property = {
    type: params.type,
    filename: params.filename,
    filesize: params.filesize,
    filetype: params.filetype,
    ...(params.valueId ? { _id: params.valueId } : {})
  }

  const { _id, properties } = await setEntity(entu, entityId, [property], { uploadExpiresIn: fileUploadSeconds })

  await triggerWebhooks(entu, _id, 'entity-edit-webhook')

  const created = properties.find((value) => value.upload)

  return { _id, upload: { ...created?.upload, valueId: created?._id?.toString(), expires: new Date(Date.now() + fileUploadSeconds * 1000).toISOString() } }
}

// Builds the property array an operation passes to setEntity. Resolvers map symbolic
// references (base type names, type names, tempIds) to entity ids - pass-through for
// proposal previews, database-backed during execution.
async function buildOperationProperties (operation, resolve) {
  const params = operation.params

  switch (operation.op) {
    case 'create_entity_type': {
      const properties = [
        { type: '_type', reference: await resolve.baseType('entity') },
        { type: 'name', string: params.name },
        ...multilingualTextProperties('label', params.label)
      ]

      if (params.labelPlural) {
        properties.push(...multilingualTextProperties('label_plural', params.labelPlural))
      }
      if (params.description) {
        properties.push(...multilingualTextProperties('description', params.description))
      }

      return properties
    }
    case 'create_property_definition': {
      const properties = [
        { type: '_type', reference: await resolve.baseType('property') },
        { type: '_parent', reference: await resolve.typeId(params.entityType) },
        { type: 'name', string: params.name },
        { type: 'type', string: params.type }
      ]

      if (params.label) {
        properties.push(...multilingualTextProperties('label', params.label))
      }
      if (params.description) {
        properties.push(...multilingualTextProperties('description', params.description))
      }
      if (params.group) {
        properties.push(...multilingualTextProperties('group', params.group))
      }
      if (params.mandatory !== undefined) {
        properties.push({ type: 'mandatory', boolean: params.mandatory })
      }
      if (params.multilingual !== undefined) {
        properties.push({ type: 'multilingual', boolean: params.multilingual })
      }
      if (params.list !== undefined) {
        properties.push({ type: 'list', boolean: params.list })
      }
      if (params.readonly !== undefined) {
        properties.push({ type: 'readonly', boolean: params.readonly })
      }
      if (params.search !== undefined) {
        properties.push({ type: 'search', boolean: params.search })
      }
      if (params.formula) {
        properties.push({ type: 'formula', string: params.formula })
      }
      if (params.ordinal !== undefined) {
        properties.push({ type: 'ordinal', number: params.ordinal })
      }
      if (params.decimals !== undefined) {
        properties.push({ type: 'decimals', number: params.decimals })
      }
      if (params.default) {
        properties.push({ type: 'default', string: params.default })
      }
      if (params.referenceQuery) {
        properties.push({ type: 'reference_query', string: params.referenceQuery })
      }
      if (params.set) {
        for (const value of params.set) {
          properties.push({ type: 'set', string: value })
        }
      }

      return properties
    }
    case 'create_entity': {
      const properties = [{ type: '_type', reference: await resolve.typeId(params.type) }]

      if (params.parent !== undefined) {
        properties.push({ type: '_parent', reference: await resolve.entityId(params.parent) })
      }

      for (const property of params.properties) {
        properties.push(await buildProperty(property, resolve))
      }

      return properties
    }
    case 'update_entity': {
      const properties = []

      for (const property of params.properties) {
        properties.push(await buildProperty(property, resolve))
      }

      return properties
    }
  }
}

// Expands a multilingual text param (array of { string, language }, or a plain legacy string) into setEntity property records
function multilingualTextProperties (type, value) {
  if (typeof value === 'string') {
    return [{ type, string: value }]
  }

  return value.map((item) => item.language ? { type, string: item.string, language: item.language } : { type, string: item.string })
}

// Resolvers used during execution - look up real entity ids from the database and the tempId map
function executionResolvers (entu, tempIdMap) {
  return {
    baseType: (name) => getBaseTypeId(entu, name),
    typeId: (value) => resolveTypeId(entu, value, tempIdMap),
    entityId: async (value) => resolveEntityId(value, tempIdMap)
  }
}

// Returns the property array as it will be passed to setEntity, with tempIds and type names left unresolved - for showing in the proposal
export async function aiPreviewOperationProperties (operation) {
  const passthrough = async (value) => value

  return buildOperationProperties(operation, { baseType: passthrough, typeId: passthrough, entityId: passthrough })
}

// Builds a single setEntity property record from an operation property object
async function buildProperty (property, resolve) {
  const result = { type: property.type }

  if (property.valueId !== undefined) {
    result._id = property.valueId
  }
  if (property.string !== undefined) {
    result.string = property.string
  }
  if (property.number !== undefined) {
    result.number = property.number
  }
  if (property.boolean !== undefined) {
    result.boolean = property.boolean
  }
  if (property.reference !== undefined) {
    result.reference = await resolve.entityId(property.reference)
  }
  if (property.date !== undefined) {
    result.date = property.date
  }
  if (property.datetime !== undefined) {
    result.datetime = property.datetime
  }
  if (property.counter !== undefined) {
    result.counter = property.counter
  }
  if (property.filename !== undefined) {
    result.filename = property.filename
    result.filesize = property.filesize
    result.filetype = property.filetype
  }
  if (property.language !== undefined) {
    result.language = property.language
  }

  return result
}

// Queue-time check so a wrong valueId fails during the chat loop (letting the model self-correct) rather than at apply.
// Only concrete entity ids can be checked - tempId targets don't exist yet and have no values to replace.
export async function aiCheckUpdatableValues (entu, operation) {
  if (operation.op !== 'update_entity' || tempIdPattern.test(operation.params._id)) return

  await assertReplaceableValues(entu, getObjectId(operation.params._id), operation.params.properties)
}

// Verifies each replaced value belongs to the entity and is not a system property other than _parent, which only another _parent may replace
async function assertReplaceableValues (entu, entityId, properties) {
  const valueIds = properties.filter((property) => property.valueId).map((property) => getObjectId(property.valueId))

  if (valueIds.length === 0) return

  const records = await entu.db.collection('property').find(
    { _id: { $in: valueIds }, entity: entityId, deleted: { $exists: false } },
    { projection: { type: true } }
  ).toArray()

  const typeById = new Map(records.map((record) => [record._id.toString(), record.type]))

  for (const property of properties.filter((value) => value.valueId)) {
    const type = typeById.get(getObjectId(property.valueId).toString())

    if (!type) {
      throw createError({ statusCode: 400, statusMessage: `Property value ${property.valueId} not found on this entity` })
    }

    if (type.startsWith('_') && type !== '_parent') {
      throw createError({ statusCode: 403, statusMessage: 'System property values can\'t be replaced' })
    }

    // A parent is replaced only by another parent, so it is never dropped through a value of another property
    if ((type === '_parent') !== (property.type === '_parent')) {
      throw createError({ statusCode: 400, statusMessage: `Property value ${property.valueId} can only be replaced by a ${type} value` })
    }
  }
}

// Soft-deletes a property with the same rights checks as the property delete route, but never system properties other than _parent
async function executeDeleteProperty (entu, params) {
  const propertyId = getObjectId(params._id)

  const property = await entu.db.collection('property').findOne({
    _id: propertyId,
    deleted: { $exists: false }
  }, {
    projection: {
      _id: false,
      entity: true,
      type: true,
      reference: true
    }
  })

  if (!property) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Property not found'
    })
  }

  if (property.type.startsWith('_') && property.type !== '_parent') {
    throw createError({
      statusCode: 403,
      statusMessage: 'Can\'t delete system property'
    })
  }

  if (serverOnlyTypes.includes(property.type)) {
    throw createError({
      statusCode: 403,
      statusMessage: `Can't delete server-managed property ${property.type}`
    })
  }

  await rejectSystemTypeDefinition(entu, property.entity)

  const entity = await entu.db.collection('entity').findOne({
    _id: property.entity
  }, {
    projection: {
      _id: false,
      'private._editor': true,
      'private._owner': true
    }
  })

  if (!entity) {
    throw createError({
      statusCode: 404,
      statusMessage: `Entity ${property.entity} not found`
    })
  }

  if (!hasRight(entu, entity, '_editor')) {
    throw createError({
      statusCode: 403,
      statusMessage: 'User not in _owner nor _editor property'
    })
  }

  const isOwner = hasRight(entu, entity, '_owner')

  checkSupportTypes(entu, [property.type], isOwner)

  // Credentials grant login AS the entity - removing one needs its _owner or the entity itself, the same as adding one
  if (isCredentialType(property.type) && !isOwner && property.entity.toString() !== entu.userStr) {
    throw createError({
      statusCode: 403,
      statusMessage: 'User not in _owner property'
    })
  }

  // Removing a parent can drop inherited rights, so like the property delete route it needs the entity's _owner, and expander rights on that parent
  if (property.type === '_parent' && !isOwner) {
    throw createError({ statusCode: 403, statusMessage: 'User not in _owner property' })
  }

  if (property.type === '_parent' && property.reference) {
    await assertParentExpander(entu, property.reference, { removing: true })
  }

  await entu.db.collection('property').updateOne({
    _id: propertyId,
    entity: property.entity
  }, {
    $set: { deleted: stampFor(entu) }
  })

  await aggregateEntity(entu, property.entity)

  await triggerWebhooks(entu, property.entity, 'entity-edit-webhook')
}

// Deletes an entity like the REST route, but only when nothing depends on it - no children, and for a type definition no entities of that type
async function executeDeleteEntity (entu, params) {
  const entityId = getObjectId(params._id)

  const entity = await entu.db.collection('entity').findOne({ _id: entityId }, { projection: { _id: false, 'private._owner': true, 'private._type.string': true } })

  if (!entity) {
    throw createError({
      statusCode: 404,
      statusMessage: `Entity ${entityId} not found`
    })
  }

  // Ownership first, so the checks below never tell a non-owner anything about the entity
  if (!hasRight(entu, entity, '_owner')) {
    throw createError({
      statusCode: 403,
      statusMessage: 'User not in _owner property'
    })
  }

  const type = entity.private?._type?.at(0)?.string

  if (type === 'database') {
    throw createError({
      statusCode: 403,
      statusMessage: 'The database entity can\'t be deleted'
    })
  }

  await rejectSystemTypeDefinition(entu, entityId)

  // Counted without a rights filter, so children the user can't see block the delete too
  if (await hasReferrer(entu, '_parent', entityId)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Entity has child entities - delete or move them first'
    })
  }

  if (type === 'entity' && await hasReferrer(entu, '_type', entityId)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Entity type is in use - delete its entities first'
    })
  }

  await deleteEntity(entu, entityId)
}

// True when any existing entity references this one through the given system property - deleted entities are gone from the entity collection
async function hasReferrer (entu, type, entityId) {
  const referrer = await entu.db.collection('entity').findOne({
    [`private.${type}.reference`]: entityId
  }, {
    projection: { _id: true }
  })

  return Boolean(referrer)
}
