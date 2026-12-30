/* eslint-disable @typescript-eslint/no-explicit-any */
import { withDefaults } from '../util/merge.js'
import { filesOf, normalizePatterns } from '../util/path.js'
import path from 'path'
import { problemIn } from './problems.js'

/** Adds the schemas of the framework and of the project; answers what is wrong with their files. */
export async function apply(server: any): Promise<string[]> {
  const problems: string[] = []
  const [baseSchemaPath, customSchemaPath] = normalizePatterns(
    ['..', 'schemas', '*.{ts,js}'],
    ['src', 'schemas', '*.{ts,js}']
  )

  const customSchemas: { schema: any; file: string }[] = []
  const customSchemaIds = new Set()
  let schemaCount = 0

  if (log.t) log.trace('Looking for custom schemas in ' + customSchemaPath)
  const customFiles = filesOf(customSchemaPath)

  for (const f of customFiles) {
    if (f.endsWith('.d.ts')) continue

    try {
      const schemaModule = await import(f)
      const schemaNames = Object.keys(schemaModule)

      schemaNames.forEach((name) => {
        const schema = schemaModule[name]
        // One object under two names, `export const` and `export default`, is one schema.
        const known = customSchemas.some((custom) => custom.schema === schema)
        if (schema && typeof schema === 'object' && schema.$id && !known) {
          customSchemas.push({ schema, file: f })
          customSchemaIds.add(schema.$id)
        }
      })
    } catch (e) {
      problems.push(problemIn(f, e))
    }
  }

  if (log.t) log.trace('Looking for base schemas in ' + baseSchemaPath)
  const baseFiles = filesOf(baseSchemaPath)

  for (const f of baseFiles) {
    if (f.endsWith('.d.ts')) continue

    try {
      const schemaFileName = path.basename(f)
      const schemaModule = await import(f)
      const schemaNames = Object.keys(schemaModule)

      schemaNames.forEach((name) => {
        const baseSchema = schemaModule[name]

        if (baseSchema && typeof baseSchema === 'object' && baseSchema.$id) {
          if (customSchemaIds.has(baseSchema.$id)) {
            // A list the project writes (`enum`, `type`, `anyOf`) is the list. `required` alone is the
            // union of the two, so that neither side loses a constraint it declared.
            const custom = customSchemas.find(({ schema }) => schema.$id === baseSchema.$id)

            if (custom) {
              const required = [custom.schema, baseSchema].flatMap((schema) =>
                Array.isArray(schema.required) ? schema.required : []
              )
              custom.schema = withDefaults(custom.schema, baseSchema)
              if (required.length > 0) custom.schema.required = [...new Set(required)]

              if (log.d) log.debug(`* Schema [${baseSchema.$id}] deeply merged with core definition`)
              if (log.w) log.warn(`* Schema [${baseSchema.$id}] overrided with custom definition`)
            }
          } else {
            if (log.d) log.debug(`* Schema [${baseSchema.$id}] from ${schemaFileName} registeerd`)
            server.addSchema(baseSchema)
            schemaCount++
          }
        } else if (name !== 'default') {
          if (log.w) log.warn(`* Schema with no $id found in ${schemaFileName} (export ${name}), cannot be registered`)
        }
      })
    } catch (e) {
      problems.push(problemIn(f, e))
    }
  }

  customSchemas.forEach(({ schema, file }) => {
    if (log.d) log.debug(`* Custom schema [${schema.$id}] registered`)
    try {
      server.addSchema(schema)
      schemaCount++
    } catch (e) {
      problems.push(problemIn(file, e))
    }
  })

  if (log.i) log.info(`Schemas loaded: ${schemaCount} referenceable by $ref`)
  return problems
}
