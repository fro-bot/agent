/** V2 session model entry, published as the `@fro-bot/runtime/session-v2` subpath so consumers skip the full barrel. */

export {DEFAULT_PRUNING_CONFIG} from '../shared/constants.js'

export type {SessionClientV2, SessionListQueryV2} from './backend-v2.js'

export {pruneSessionsV2} from './prune-v2.js'

export type {PruneSessionsV2Options, PruneSessionsV2Result} from './prune-v2.js'

export {createSessionReaderV2} from './reader-v2.js'

export {getSessionInfoV2, listSessionsV2, SEARCH_MAX_SESSIONS, searchSessionsV2} from './search-v2.js'

export type {SessionDetailsV2} from './search-v2.js'

export {latestTodosV2} from './storage-message-mappers-v2.js'

export {
  getSessionMessagesV2,
  getSessionTodosV2,
  getSessionV2,
  listSessionsForDirectoryV2,
  listSessionsForPruningV2,
  SESSION_LIST_MAX_PAGES,
} from './storage-v2.js'

export type {MessageV2, PartV2, SessionInfoV2, TodoItemV2} from './types-v2.js'
