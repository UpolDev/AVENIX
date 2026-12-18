package main

import (
  "errors"
  "io"
  "log"
  "net/http"
  "os"
  "strings"
  "sync"
  "time"

  "github.com/golang-jwt/jwt/v5"
  "github.com/gorilla/websocket"
  "github.com/pion/webrtc/v4"
)

type Claims struct {
  Room string "json:\"room\""
  CanPublish bool "json:\"canPublish\""
  TokenType string "json:\"tokenType\""
  jwt.RegisteredClaims
}
type Signal struct {
  Type string "json:\"type\""
  SDP string "json:\"sdp,omitempty\""
  Candidate *webrtc.ICECandidateInit "json:\"candidate,omitempty\""
  Error string "json:\"error,omitempty\""
}
type PublishedTrack struct { sourceID string; local *webrtc.TrackLocalStaticRTP }
type Peer struct {
  id string
  conn *websocket.Conn
  pc *webrtc.PeerConnection
  room *Room
  send chan Signal
  done chan struct{}
  writeMu sync.Mutex
  negotiateMu sync.Mutex
  negotiationPending bool
  ready bool
  pendingTracks []*PublishedTrack
}
type Room struct { mu sync.RWMutex; peers map[string]*Peer; tracks []*PublishedTrack }

var (
  roomsMu sync.Mutex
  rooms = map[string]*Room{}
  upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
)

func roomFor(id string) *Room {
  roomsMu.Lock(); defer roomsMu.Unlock()
  if rooms[id] == nil { rooms[id] = &Room{peers: map[string]*Peer{}} }
  return rooms[id]
}
func verifyToken(raw, room string) (*Claims, error) {
  secret := os.Getenv("AVENIX_SFU_JWT_SECRET")
  if len(secret) < 32 { return nil, errors.New("SFU token secret is not configured") }
  claims := &Claims{}
  token, err := jwt.ParseWithClaims(raw, claims, func(t *jwt.Token) (any,error) {
    if t.Method != jwt.SigningMethodHS256 { return nil, errors.New("unexpected signing method") }
    return []byte(secret), nil
  }, jwt.WithIssuer("avenix-api"), jwt.WithAudience("avenix-sfu"), jwt.WithExpirationRequired(), jwt.WithLeeway(5*time.Second))
  if err != nil || !token.Valid { return nil, errors.New("invalid or expired access token") }
  if claims.TokenType != "media" || claims.Room != room || claims.Subject == "" { return nil, errors.New("token does not grant access to this room") }
  return claims,nil
}
func send(p *Peer, msg Signal) { select { case <-p.done: return; case p.send <- msg: default: log.Printf("signaling queue full for %s",p.id) } }
func writeLoop(p *Peer) {
  for {
    var msg Signal
    select { case <-p.done: return; case msg = <-p.send: }
    p.writeMu.Lock()
    _ = p.conn.SetWriteDeadline(time.Now().Add(10*time.Second))
    err := p.conn.WriteJSON(msg)
    p.writeMu.Unlock()
    if err != nil { return }
  }
}
func negotiate(p *Peer) {
  p.negotiateMu.Lock()
  if !p.negotiationPending || p.pc.SignalingState()!=webrtc.SignalingStateStable { p.negotiateMu.Unlock(); return }
  p.negotiationPending=false
  offer,err := p.pc.CreateOffer(nil)
  if err == nil { err=p.pc.SetLocalDescription(offer) }
  if err != nil { p.negotiationPending=true; p.negotiateMu.Unlock(); send(p,Signal{Type:"error",Error:err.Error()}); return }
  p.negotiateMu.Unlock()
  send(p,Signal{Type:"offer",SDP:offer.SDP})
}
func attachTrack(target *Peer, track *PublishedTrack) {
  target.negotiateMu.Lock()
  if _,err:=target.pc.AddTrack(track.local); err != nil { target.negotiateMu.Unlock(); log.Printf("attach RTP track: %v",err); return }
  target.negotiationPending=true
  target.negotiateMu.Unlock()
  go negotiate(target)
}
func publishTrack(source *Peer, remote *webrtc.TrackRemote) {
  local,err:=webrtc.NewTrackLocalStaticRTP(remote.Codec().RTPCodecCapability,remote.ID(),source.id)
  if err != nil { log.Printf("create RTP forwarder: %v",err); return }
  published:=&PublishedTrack{sourceID:source.id,local:local}
  source.room.mu.Lock()
  source.room.tracks=append(source.room.tracks,published)
  targets:=make([]*Peer,0,len(source.room.peers))
  for _,p:=range source.room.peers {
    if p.id==source.id { continue }
    if p.ready { targets=append(targets,p) } else { p.pendingTracks=append(p.pendingTracks,published) }
  }
  source.room.mu.Unlock()
  for _,target:=range targets { attachTrack(target,published) }
  for {
    packet,_,readErr:=remote.ReadRTP()
    if readErr!=nil { return }
    if writeErr:=local.WriteRTP(packet); writeErr!=nil && !errors.Is(writeErr,io.ErrClosedPipe) { log.Printf("RTP forward: %v",writeErr); return }
  }
}
func configuredICEServers() []webrtc.ICEServer {
  servers := []webrtc.ICEServer{}
  if raw := strings.TrimSpace(os.Getenv("SFU_STUN_URLS")); raw != "" {
    servers = append(servers, webrtc.ICEServer{URLs: strings.Split(raw, ",")})
  }
  if raw := strings.TrimSpace(os.Getenv("SFU_TURN_URLS")); raw != "" {
    servers = append(servers, webrtc.ICEServer{URLs: strings.Split(raw, ","), Username: os.Getenv("SFU_TURN_USERNAME"), Credential: os.Getenv("SFU_TURN_CREDENTIAL")})
  }
  return servers
}
func handlePeer(w http.ResponseWriter,r *http.Request) {
  roomID:=strings.TrimPrefix(r.URL.Path,"/v1/rooms/")
  roomID=strings.TrimSuffix(roomID,"/ws")
  if roomID=="" || strings.Contains(roomID,"/") { http.Error(w,"invalid room",400); return }
  raw:=strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"),"Bearer "))
  claims,err:=verifyToken(raw,roomID)
  if err!=nil { http.Error(w,"unauthorized",401); return }
  conn,err:=upgrader.Upgrade(w,r,nil)
  if err!=nil { return }
  room:=roomFor(roomID)
  pc,err:=webrtc.NewPeerConnection(webrtc.Configuration{ICEServers: configuredICEServers()})
  if err!=nil { _=conn.Close(); return }
  peer:=&Peer{id:claims.Subject,conn:conn,pc:pc,room:room,send:make(chan Signal,64),done:make(chan struct{})}
  room.mu.Lock()
  if _,exists:=room.peers[peer.id]; exists { room.mu.Unlock(); _=pc.Close(); _=conn.Close(); return }
  room.peers[peer.id]=peer
  room.mu.Unlock()
  go writeLoop(peer)
  initialOffer := true
  pc.OnICECandidate(func(c *webrtc.ICECandidate) { if c!=nil { candidate:=c.ToJSON(); send(peer,Signal{Type:"ice",Candidate:&candidate}) } })
  pc.OnTrack(func(track *webrtc.TrackRemote,_ *webrtc.RTPReceiver) {
    if !claims.CanPublish { send(peer,Signal{Type:"error",Error:"publishing is not allowed for this token"}); _=pc.Close(); return }
    go publishTrack(peer,track)
  })
  pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
    if state==webrtc.PeerConnectionStateFailed || state==webrtc.PeerConnectionStateClosed || state==webrtc.PeerConnectionStateDisconnected {
      room.mu.Lock(); delete(room.peers,peer.id); room.mu.Unlock()
      _=pc.Close(); _=conn.Close()
    }
  })
  for {
    var msg Signal
    if err:=conn.ReadJSON(&msg); err!=nil { break }
    switch msg.Type {
    case "offer":
      if msg.SDP=="" { send(peer,Signal{Type:"error",Error:"SDP offer is required"}); continue }
      if err:=pc.SetRemoteDescription(webrtc.SessionDescription{Type:webrtc.SDPTypeOffer,SDP:msg.SDP}); err!=nil { send(peer,Signal{Type:"error",Error:err.Error()}); continue }
      if initialOffer {
        room.mu.Lock()
        existing:=append([]*PublishedTrack(nil),room.tracks...)
        peer.pendingTracks=nil
        room.mu.Unlock()
        for _,track:=range existing {
          if track.sourceID!=peer.id {
            if _,addErr:=pc.AddTrack(track.local); addErr!=nil { log.Printf("attach existing RTP track: %v",addErr) }
          }
        }
        initialOffer=false
      }
      answer,err:=pc.CreateAnswer(nil)
      if err==nil { err=pc.SetLocalDescription(answer) }
      if err!=nil { send(peer,Signal{Type:"error",Error:err.Error()}); continue }
      send(peer,Signal{Type:"answer",SDP:answer.SDP})
      if !peer.ready {
        room.mu.Lock()
        peer.ready=true
        pending:=append([]*PublishedTrack(nil),peer.pendingTracks...)
        peer.pendingTracks=nil
        room.mu.Unlock()
        for _,track:=range pending { attachTrack(peer,track) }
      }
    case "answer":
      if msg.SDP!="" {
        if err:=pc.SetRemoteDescription(webrtc.SessionDescription{Type:webrtc.SDPTypeAnswer,SDP:msg.SDP}); err!=nil {
          send(peer,Signal{Type:"error",Error:err.Error()})
        } else {
          go negotiate(peer)
        }
      }
    case "ice":
      if msg.Candidate!=nil { if err:=pc.AddICECandidate(*msg.Candidate); err!=nil { send(peer,Signal{Type:"error",Error:err.Error()}) } }
    default:
      send(peer,Signal{Type:"error",Error:"unknown signaling message type"})
    }
  }
  room.mu.Lock(); delete(room.peers,peer.id); room.mu.Unlock()
  _=pc.Close(); _=conn.Close(); close(peer.done)
}
func main() {
  addr:=os.Getenv("SFU_LISTEN_ADDR")
  if addr=="" { addr=":8080" }
  mux:=http.NewServeMux()
  mux.HandleFunc("/health",func(w http.ResponseWriter,_ *http.Request) {
    w.Header().Set("Content-Type","application/json")
    _,_=w.Write([]byte("{\"ok\":true,\"service\":\"avenix-sfu\"}"))
  })
  mux.HandleFunc("/v1/rooms/",handlePeer)
  log.Printf("AVENIX SFU listening on %s",addr)
  log.Fatal(http.ListenAndServe(addr,mux))
}
