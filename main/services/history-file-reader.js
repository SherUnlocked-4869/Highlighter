'use strict'

const fs = require('node:fs')

const FILE_CONCURRENCY = 4

function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

function createHistoryFileReader(fileSystem = fs.promises) {
  const pageQueue = []
  const scanQueue = []
  let active = 0

  function drain() {
    while (active < FILE_CONCURRENCY && (pageQueue.length || scanQueue.length)) {
      const { operation, resolve, reject } = pageQueue.shift() || scanQueue.shift()
      active++
      Promise.resolve().then(operation).then(resolve, reject).finally(() => {
        active--
        drain()
      })
    }
  }

  function read(operation, urgent = false) {
    return new Promise((resolve, reject) => {
      const queue = urgent ? pageQueue : scanQueue
      queue.push({ operation, resolve, reject })
      drain()
    })
  }

  return {
    stat(filePath, urgent) {
      if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return Promise.resolve(null)
      return read(async () => {
        try {
          return await fileSystem.stat(filePath)
        } catch (error) {
          if (isMissing(error)) return null
          throw error
        }
      }, urgent)
    },
    readdir(directory) {
      return read(async () => {
        try {
          return await fileSystem.readdir(directory, { withFileTypes: true })
        } catch (error) {
          if (isMissing(error)) return []
          throw error
        }
      })
    }
  }
}

// Pull one item at a time per worker so a large history never queues all stat calls.
// If a worker fails, wait for work already started before handing the scan slot back.
async function forEachHistoryFile(items, visit) {
  const iterator = items[Symbol.iterator]()
  let failure = null
  async function work() {
    while (!failure) {
      const item = iterator.next()
      if (item.done) return
      try {
        await visit(item.value)
      } catch (error) {
        failure = error
      }
    }
  }
  await Promise.all(Array.from({ length: FILE_CONCURRENCY }, work))
  if (failure) throw failure
}

module.exports = { createHistoryFileReader, forEachHistoryFile, FILE_CONCURRENCY }
