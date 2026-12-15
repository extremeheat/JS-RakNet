import { Server, Client, EncapsulatedPacket } from '../src/index'
import { Connection } from '../src/Connection'
import ServerName from '../src/utils/ServerName'
import crypto from 'crypto'
import BinaryStream from '@jsprismarine/jsbinaryutils'
import Reliability from '../src/protocol/reliability'
import Identifiers from '../src/protocol/Identifiers'
import Dgram from 'dgram'

globalThis.debuggingRaknet = true

async function createBasicClientServer(hostname, port) {
  var listener, client
  await new Promise((res, rej) => {
    console.log(this)
    listener = new Server(hostname, port, new ServerName())
    listener.listen().then(() => {
      console.log(`Listening on ${hostname}:${port}`)
    })

    let serverOpened = false
    listener.on('openConnection', () => {
      serverOpened = true
    })

    client = new Client(hostname, port)

    client.ping(serverName => {
      console.log('PONG MOTD', serverName)
      client.connect().then(() => {
        console.log(`[client] created socket`)
      })
    })
    client.on('connecting', () => {
      console.log(`[client] connecting to ${hostname}/${port}`)
    })
    client.on('connected', () => {
      console.log(`[client] connected!`)
      setTimeout(() => {
        if (serverOpened) res(true)
        else rej("Server did not open connection")
      }, 500)
    })
  })
  return [listener, client]
}

async function sendTest(server: Server, client: Client) {
  return new Promise((res) => {
    const pushed = []
    for (var i = 0; i < 10; i++) {
      const packet = new EncapsulatedPacket()
      packet.reliability = 0
      const buf = crypto.randomBytes(64)
      buf.writeUInt8(0xfe, 0)
      packet.buffer = buf
      pushed.push(buf)
      // console.info('SENDING', buf)
      client.connection.addEncapsulatedToQueue(packet)
    }

    let got = 0

    const serverClient = server.connections.values()[0]

    server.on('encapsulated', (buf) => {
      console.log('Encap', buf)
      got++
      if (got == 10) res(true)
    })
  })
}
let got = 0

async function testOrdered(server: Server, client: Client) {
  return new Promise((res) => {
    const pushed = []
    const count = 10
    for (var i = 0; i < count; i++) {
      const packet = new EncapsulatedPacket()
      packet.reliability = Reliability.ReliableOrdered
      const stream = new BinaryStream()
      stream.writeByte(0xfe)
      stream.writeByte(i)
      stream.append(crypto.randomBytes(2048))
      const buf = stream.getBuffer()
      packet.buffer = buf
      pushed[i] = buf
      // console.info('SENDING', buf)
      client.connection.addEncapsulatedToQueue(packet)
    }

    setTimeout(() => { // extra packet
      const packet = new EncapsulatedPacket()
      packet.reliability = Reliability.ReliableOrdered
      packet.buffer = Buffer.from([0xfe, count])
      pushed.push(packet.buffer)
      // console.info('SENDING F')
      client.connection.addEncapsulatedToQueue(packet, 1)
    }, 10)

    let last = 0

    server.on('encapsulated', (encap) => {
      // console.log('Encap', encap)
      const buf = encap.buffer
      got = buf.readUInt8(1, 1)
      if (last && got != (last + 1)) {
        console.warn(got, encap.buffer)
        throw Error(`got unordered ${got} != ${last}`)
      }
      if (pushed[got].toString('hex') != buf.toString('hex')) {
        throw Error(`Message mismatch ${pushed[got].toString('hex')} != ${buf.toString('hex')}`)
      }
      console.warn('Got', got, encap.buffer)
      last = got
      if (got == count) {
        server.removeAllListeners('encapsulated')
        res(true)
      }
    })
  })
}

async function testOutOfOrder(server: Server, client: Client) {
  return new Promise((res) => {
    const pushed = []
    var d = 0
    // @ts-ignore
    client._sendBuffer = client.sendBuffer
    // @ts-ignore
    client.sendBuffer = function (...args) {
      d++
      if (d % 4 == 0) return // force lost
      setTimeout(() => {
        // console.warn('sending', d)
        // @ts-ignore
        client._sendBuffer(...args)
      }, Math.random() * 100 | 0)
    }

    for (var i = 0; i < 10; i++) {
      const packet = new EncapsulatedPacket()
      packet.reliability = Reliability.ReliableOrdered
      const stream = new BinaryStream()
      stream.writeByte(0xfe)
      stream.writeByte(i)
      stream.append(crypto.randomBytes(1028))
      const buf = stream.getBuffer()
      packet.buffer = buf
      pushed.push(buf)
      // console.info('SENDING', buf)
      client.connection.addEncapsulatedToQueue(packet)
    }

    let last = 0

    server.on('encapsulated', (encap) => {
      // console.log('Encap', encap)
      const buf = encap.buffer
      got = buf.readUInt8(1, 1)
      if (last && got != (last + 1)) {
        throw Error(`got unordered ${got} != ${last}`)
      }
      console.warn('Got', got)
      last = got
      if (got == 9) {
        server.removeAllListeners('encapsulated')
        res(true)
      }
    })
  })
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

function sendEncapsulated(connection: Connection, buffer: Buffer) {
  const packet = new EncapsulatedPacket()
  packet.reliability = 0
  packet.buffer = buffer
  connection.addEncapsulatedToQueue(packet, 1)
}

async function testMalformedPackets(server: Server, client: Client) {
  const send = (buffer: Buffer) => sendEncapsulated(client.connection, buffer)

  send(Buffer.from([Identifiers.ConnectedPing]))
  send(Buffer.alloc(0))
  client.sendBuffer(Buffer.from([Identifiers.AcknowledgePacket]))
  client.sendBuffer(Buffer.from([Identifiers.NacknowledgePacket]))
  const split = new EncapsulatedPacket()
  split.reliability = 0
  split.split = true
  split.splitCount = 1
  split.splitIndex = 1
  split.splitID = 1
  split.buffer = Buffer.from([Identifiers.ConnectedPing])
  client.connection.addEncapsulatedToQueue(split, 1)
  await sleep(100)

  await new Promise((resolve) => {
    server.once('encapsulated', (packet: EncapsulatedPacket) => {
      if (!packet.buffer.equals(Buffer.from([0xfe, 0x42]))) {
        throw new Error('Unexpected packet after malformed input')
      }
      resolve(true)
    })
    send(Buffer.from([0xfe, 0x42]))
  })
}

async function testMalformedOfflinePackets(server: Server) {
  const socket = Dgram.createSocket('udp4')
  try {
    for (const id of [Identifiers.UnconnectedPing, Identifiers.OpenConnectionRequest1, Identifiers.OpenConnectionRequest2]) {
      await new Promise<void>((resolve, reject) => {
        socket.send(Buffer.from([id]), server.port, '127.0.0.1', error => error ? reject(error) : resolve())
      })
    }
  } finally {
    socket.close()
  }
  await sleep(100)
}

async function testMalformedConnectionRequest(server: Server) {
  const existing = new Set(server.connections.values())
  let closed = false
  const onClose = () => { closed = true }
  server.on('closeConnection', onClose)
  const sendConnectionRequest = Connection.prototype.sendConnectionRequest
  Connection.prototype.sendConnectionRequest = function () {
    sendEncapsulated(this, Buffer.from([Identifiers.ConnectionRequest]))
  }

  const client = new Client('127.0.0.1', server.port)
  try {
    await client.connect()
    if (!client.connection) throw new Error('Probe did not reach the connection request')
    await sleep(100)
    const peer = [...server.connections.values()].find(connection => !existing.has(connection))
    if (!peer) throw new Error('Server did not create the probe connection')
    peer.update(peer.lastUpdate + 10001)
    if (!server.running || server.connections.has(peer.address.hash) || closed) {
      throw new Error('Timed-out peer stopped the listener, remained connected, or emitted a close event')
    }
  } finally {
    server.removeListener('closeConnection', onClose)
    Connection.prototype.sendConnectionRequest = sendConnectionRequest
    client.running = false
    client.socket.close()
  }
}

async function testPeerDisconnect(server: Server, client: Client) {
  const peer = server.connections.values().next().value as Connection
  let closed: Connection
  server.once('closeConnection', (connection: Connection) => { closed = connection })

  sendEncapsulated(client.connection, Buffer.from([Identifiers.DisconnectNotification]))
  await sleep(100)

  if (!server.running || server.connections.has(peer.address.hash) || closed !== peer) {
    throw new Error('Peer disconnect stopped the listener or missed the close event')
  }

  const probe = new Client('127.0.0.1', server.port)
  try {
    await new Promise<void>(resolve => probe.ping(() => resolve()))
  } finally {
    probe.socket.close()
  }
}

// Script intended to test, it istantiate a new RakNet listener 
async function test(hostname = '0.0.0.0', port = 19160) {
  const [server, client] = await createBasicClientServer(hostname, port)
  console.log('============')
  await sendTest(server,client)
  await sleep(100)
  console.log('============')
  await testOrdered(server, client)
  await sleep(100)
  await testMalformedOfflinePackets(server)
  await testMalformedConnectionRequest(server)
  await testMalformedPackets(server, client)
  await testPeerDisconnect(server, client)
  console.log('============')
  // await testOutOfOrder(server, client)
}

test().then(() => {
  console.log('OK')
  process.exit(0) // ok
})
setTimeout(() => { // if not resolved within 4s, probably failed
  console.log('Got', got)
  throw Error('test timed out')
}, 9900)
