package main

import (
  "errors"
  "fmt"
  "log"
  "net/http"
  "os"
  "strconv"
  "strings"
  "sync"
  "sync/atomic"
  "time"

  "github.com/golang-jwt/jwt/v5"
  "github.com/gorilla/websocket"
  "github.com/pion/rtcp"
  "github.com/pion/webrtc/v4"
)

type Claims struct {
  Room string `json:"room"`
  CanPublish bool `json:"canPublish"`
  TokenType string `json:"tokenType"`
  jwt.RegisteredClaims
}
type Signal struct {
  Type string `json:"type"`
  SDP string `json:"sdp,omitempty"`
  Candidate *webrtc.ICECandidateInit `json:"candidate,omitempty"`
  Error string `json:"error,omitempty"`
  PeerID string `json:"peerId,omitempty"`
  Peers []string `json:"peers,omitempty"`
}
type PublishedTrack struct {
  key, sourceID string
  sourceSSRC uint32
  local *webrtc.TrackLocalStaticRTP
  done chan struct{}
  once sync.Once
}
func (t *PublishedTrack) stop() { t.once.Do(func(){ close(t.done) }) }

type Peer struct {
  id string
  conn *websocket.Conn
  pc *webrtc.PeerConnection
  room *Room
  canPublish bool
  send chan Signal
  done chan struct{}
  once sync.Once
  mu sync.Mutex
  closed, ready bool
  senders map[string]*webrtc.RTPSender
  pending map[string]*PublishedTrack
  remoteICE []webrtc.ICECandidateInit
  negMu sync.Mutex
  negotiationPending bool
}
type Room struct {
  id string
  mu sync.RWMutex
  peers map[string]*Peer
  tracks map[string]*PublishedTrack
}

var (
  roomsMu sync.Mutex
  rooms = map[string]*Room{}
  activePeers atomic.Int64
  upgrader = websocket.Upgrader{ReadBufferSize:4096, WriteBufferSize:4096, CheckOrigin:checkOrigin}
)

func checkOrigin(r *http.Request) bool {
  origin := strings.TrimSpace(r.Header.Get("Origin"))
  if origin == "" { return true } // Native Android clients normally omit Origin.
  for _, allowed := range strings.Split(os.Getenv("SFU_ALLOWED_ORIGINS"), ",") {
    if strings.TrimSpace(allowed) == origin { return true }
  }
  return false
}
func roomFor(id string) *Room {
  roomsMu.Lock(); defer roomsMu.Unlock()
  if rooms[id] == nil { rooms[id] = &Room{id:id, peers:map[string]*Peer{}, tracks:map[string]*PublishedTrack{}} }
  return rooms[id]
}
func verifyToken(raw, room string) (*Claims,error) {
  secret := os.Getenv("AVENIX_SFU_JWT_SECRET")
  if len(secret) < 32 { return nil, errors.New("SFU token secret is not configured") }
  claims := &Claims{}
  token,err := jwt.ParseWithClaims(raw,claims,func(t *jwt.Token)(any,error){
    if t.Method != jwt.SigningMethodHS256 { return nil,errors.New("unexpected signing method") }
    return []byte(secret),nil
  },jwt.WithIssuer("avenix-api"),jwt.WithAudience("avenix-sfu"),jwt.WithExpirationRequired(),jwt.WithLeeway(5*time.Second))
  if err != nil || token == nil || !token.Valid { return nil,errors.New("invalid or expired access token") }
  if claims.TokenType!="media" || claims.Room!=room || claims.Subject=="" { return nil,errors.New("token does not grant access to this room") }
  return claims,nil
}
func send(p *Peer, msg Signal) {
  select { case <-p.done: return; case p.send<-msg: default: log.Printf("signaling queue full peer=%s room=%s",p.id,p.room.id) }
}
func (p *Peer) writeLoop() {
  ticker:=time.NewTicker(25*time.Second); defer ticker.Stop()
  for {
    select {
    case <-p.done: return
    case msg:=<-p.send:
      _=p.conn.SetWriteDeadline(time.Now().Add(10*time.Second))
      if err:=p.conn.WriteJSON(msg); err!=nil { p.cleanup(); return }
    case <-ticker.C:
      _=p.conn.SetWriteDeadline(time.Now().Add(10*time.Second))
      if err:=p.conn.WriteMessage(websocket.PingMessage,nil); err!=nil { p.cleanup(); return }
    }
  }
}
func (p *Peer) queueNegotiation() {
  p.negMu.Lock(); p.negotiationPending=true; p.negMu.Unlock()
  go p.negotiate()
}
func (p *Peer) negotiate() {
  p.negMu.Lock(); defer p.negMu.Unlock()
  p.mu.Lock(); closed:=p.closed; p.mu.Unlock()
  if closed || !p.negotiationPending || p.pc.SignalingState()!=webrtc.SignalingStateStable { return }
  p.negotiationPending=false
  offer,err:=p.pc.CreateOffer(nil)
  if err==nil { err=p.pc.SetLocalDescription(offer) }
  if err!=nil { p.negotiationPending=true; send(p,Signal{Type:"error",Error:"renegotiation failed: "+err.Error()}); return }
  send(p,Signal{Type:"offer",SDP:offer.SDP})
}
func (p *Peer) attachTrack(t *PublishedTrack, renegotiate bool) {
  p.mu.Lock()
  if p.closed || p.senders[t.key]!=nil { p.mu.Unlock(); return }
  sender,err:=p.pc.AddTrack(t.local)
  if err!=nil { p.mu.Unlock(); log.Printf("add subscriber track: %v",err); return }
  p.senders[t.key]=sender
  p.mu.Unlock()
  go drainRTCP(sender,p.room,t.sourceID,t.sourceSSRC)
  if renegotiate { p.queueNegotiation() }
}
func drainRTCP(sender *webrtc.RTPSender, room *Room, sourceID string, sourceSSRC uint32) {
  buf:=make([]byte,1500)
  for {
    n,_,err:=sender.Read(buf); if err!=nil { return }
    packets,err:=rtcp.Unmarshal(buf[:n]); if err!=nil { continue }
    forward:=make([]rtcp.Packet,0,len(packets))
    for _,packet:=range packets {
      switch v:=packet.(type) {
      case *rtcp.PictureLossIndication:
        v.MediaSSRC=sourceSSRC; forward=append(forward,v)
      case *rtcp.TransportLayerNack:
        v.MediaSSRC=sourceSSRC; forward=append(forward,v)
      case *rtcp.FullIntraRequest:
        for i:=range v.FIR { v.FIR[i].SSRC=sourceSSRC }; forward=append(forward,v)
      }
    }
    if len(forward)==0 { continue }
    room.mu.RLock(); source:=room.peers[sourceID]; room.mu.RUnlock()
    if source!=nil { if err:=source.pc.WriteRTCP(forward); err!=nil { log.Printf("RTCP feedback forward: %v",err) } }
  }
}
func (p *Peer) flushICE() {
  p.mu.Lock(); pending:=append([]webrtc.ICECandidateInit(nil),p.remoteICE...); p.remoteICE=nil; p.mu.Unlock()
  for _,c:=range pending { if err:=p.pc.AddICECandidate(c); err!=nil { send(p,Signal{Type:"error",Error:"invalid ICE candidate: "+err.Error()}) } }
}
func (p *Peer) addICE(c webrtc.ICECandidateInit) {
  p.mu.Lock()
  if p.closed { p.mu.Unlock(); return }
  if p.pc.RemoteDescription()==nil {
    if len(p.remoteICE)>=128 { p.mu.Unlock(); send(p,Signal{Type:"error",Error:"too many queued ICE candidates"}); return }
    p.remoteICE=append(p.remoteICE,c); p.mu.Unlock(); return
  }
  p.mu.Unlock()
  if err:=p.pc.AddICECandidate(c); err!=nil { send(p,Signal{Type:"error",Error:"invalid ICE candidate: "+err.Error()}) }
}
func (p *Peer) publish(remote *webrtc.TrackRemote) {
  p.mu.Lock(); allowed:=p.canPublish && !p.closed; p.mu.Unlock()
  if !allowed { send(p,Signal{Type:"error",Error:"publishing is not allowed"}); p.cleanup(); return }
  key:=p.id+":"+remote.ID()+":"+remote.StreamID()
  local,err:=webrtc.NewTrackLocalStaticRTP(remote.Codec().RTPCodecCapability,remote.ID(),remote.StreamID())
  if err!=nil { send(p,Signal{Type:"error",Error:"unsupported media track"}); return }
  t:=&PublishedTrack{key:key,sourceID:p.id,sourceSSRC:uint32(remote.SSRC()),local:local,done:make(chan struct{})}
  p.room.mu.Lock()
  if _,exists:=p.room.tracks[key]; exists { p.room.mu.Unlock(); return }
  p.room.tracks[key]=t
  targets:=make([]*Peer,0,len(p.room.peers))
  for _,target:=range p.room.peers {
    if target.id==p.id { continue }
    target.mu.Lock()
    if target.ready { targets=append(targets,target) } else { target.pending[key]=t }
    target.mu.Unlock()
  }
  p.room.mu.Unlock()
  for _,target:=range targets { target.attachTrack(t,true) }
  for {
    packet,_,readErr:=remote.ReadRTP()
    if readErr!=nil { break }
    if writeErr:=local.WriteRTP(packet); writeErr!=nil {
      select { case <-t.done: return; default: }
      log.Printf("RTP forward stopped peer=%s track=%s: %v",p.id,remote.ID(),writeErr); break
    }
    select { case <-t.done: return; default: }
  }
  p.removeTrack(key)
}
func (p *Peer) removeTrack(key string) {
  p.room.mu.Lock()
  t:=p.room.tracks[key]
  if t==nil { p.room.mu.Unlock(); return }
  delete(p.room.tracks,key)
  targets:=make([]*Peer,0,len(p.room.peers))
  for _,peer:=range p.room.peers { if peer.id!=t.sourceID { targets=append(targets,peer) } }
  p.room.mu.Unlock()
  t.stop()
  for _,target:=range targets {
    target.mu.Lock(); sender:=target.senders[key]; delete(target.senders,key); delete(target.pending,key); target.mu.Unlock()
    if sender!=nil { if err:=target.pc.RemoveTrack(sender); err!=nil { log.Printf("remove subscriber track: %v",err) }; target.queueNegotiation() }
  }
}
func (p *Peer) cleanup() {
  p.once.Do(func(){
    p.mu.Lock(); p.closed=true; p.mu.Unlock(); close(p.done)
    p.room.mu.Lock()
    delete(p.room.peers,p.id)
    for _,other:=range p.room.peers { send(other,Signal{Type:"peer-left",PeerID:p.id}) }
    own:=[]string{}
    for key,t:=range p.room.tracks { if t.sourceID==p.id { own=append(own,key) } }
    p.room.mu.Unlock()
    for _,key:=range own { p.removeTrack(key) }
    _=p.pc.Close(); _=p.conn.Close(); activePeers.Add(-1)
  })
}
func splitCSV(raw string) []string {
  out:=[]string{}
  for _,v:=range strings.Split(raw,",") { if v=strings.TrimSpace(v); v!="" { out=append(out,v) } }
  return out
}
func configuredICEServers() []webrtc.ICEServer {
  out:=[]webrtc.ICEServer{}
  if v:=strings.TrimSpace(os.Getenv("SFU_STUN_URLS")); v!="" { out=append(out,webrtc.ICEServer{URLs:splitCSV(v)}) }
  if v:=strings.TrimSpace(os.Getenv("SFU_TURN_URLS")); v!="" { out=append(out,webrtc.ICEServer{URLs:splitCSV(v),Username:os.Getenv("SFU_TURN_USERNAME"),Credential:os.Getenv("SFU_TURN_CREDENTIAL")}) }
  return out
}
func newPeerConnection() (*webrtc.PeerConnection,error) {
  setting:=webrtc.SettingEngine{}
  min,max:=strings.TrimSpace(os.Getenv("SFU_UDP_MIN_PORT")),strings.TrimSpace(os.Getenv("SFU_UDP_MAX_PORT"))
  if min!="" || max!="" {
    a,e1:=strconv.ParseUint(min,10,16); b,e2:=strconv.ParseUint(max,10,16)
    if e1!=nil || e2!=nil || a==0 || b<a { return nil,errors.New("invalid SFU UDP port range") }
    if err:=setting.SetEphemeralUDPPortRange(uint16(a),uint16(b)); err!=nil { return nil,err }
  }
  return webrtc.NewAPI(webrtc.WithSettingEngine(setting)).NewPeerConnection(webrtc.Configuration{ICEServers:configuredICEServers()})
}
func maxPeers() int {
  n,err:=strconv.Atoi(os.Getenv("SFU_MAX_PEERS_PER_ROOM"))
  if err!=nil || n<2 || n>100 { return 32 }
  return n
}
func handlePeer(w http.ResponseWriter,r *http.Request) {
  roomID:=strings.TrimPrefix(r.URL.Path,"/v1/rooms/"); roomID=strings.TrimSuffix(roomID,"/ws")
  if roomID=="" || strings.Contains(roomID,"/") { http.Error(w,"invalid room",400); return }
  if r.Method!=http.MethodGet { http.Error(w,"method not allowed",405); return }
  raw:=strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"),"Bearer "))
  claims,err:=verifyToken(raw,roomID); if err!=nil { http.Error(w,"unauthorized",401); return }
  conn,err:=upgrader.Upgrade(w,r,nil); if err!=nil { return }
  conn.SetReadLimit(1<<20); _=conn.SetReadDeadline(time.Now().Add(60*time.Second))
  conn.SetPongHandler(func(string)error{return conn.SetReadDeadline(time.Now().Add(60*time.Second))})
  room:=roomFor(roomID); pc,err:=newPeerConnection()
  if err!=nil { _=conn.Close(); http.Error(w,"media transport unavailable",503); return }
  p:=&Peer{id:claims.Subject,conn:conn,pc:pc,room:room,canPublish:claims.CanPublish,send:make(chan Signal,128),done:make(chan struct{}),senders:map[string]*webrtc.RTPSender{},pending:map[string]*PublishedTrack{}}
  room.mu.Lock()
  if len(room.peers)>=maxPeers() { room.mu.Unlock(); _=pc.Close(); _=conn.WriteControl(websocket.CloseMessage,websocket.FormatCloseMessage(websocket.CloseTryAgainLater,"room full"),time.Now().Add(5*time.Second)); _=conn.Close(); return }
  if _,exists:=room.peers[p.id]; exists { room.mu.Unlock(); _=pc.Close(); _=conn.WriteControl(websocket.CloseMessage,websocket.FormatCloseMessage(websocket.ClosePolicyViolation,"identity already connected"),time.Now().Add(5*time.Second)); _=conn.Close(); return }
  existing:=[]string{}
  for id,peer:=range room.peers { existing=append(existing,id); send(peer,Signal{Type:"peer-joined",PeerID:p.id}) }
  room.peers[p.id]=p; room.mu.Unlock()
  activePeers.Add(1); go p.writeLoop(); send(p,Signal{Type:"peers",Peers:existing})
  pc.OnICECandidate(func(c *webrtc.ICECandidate){if c!=nil{v:=c.ToJSON();send(p,Signal{Type:"ice",Candidate:&v})}})
  pc.OnTrack(func(t *webrtc.TrackRemote,_ *webrtc.RTPReceiver){go p.publish(t)})
  pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState){if s==webrtc.PeerConnectionStateFailed||s==webrtc.PeerConnectionStateClosed||s==webrtc.PeerConnectionStateDisconnected{p.cleanup()}})
  initial:=true
  for {
    var msg Signal
    if err:=conn.ReadJSON(&msg); err!=nil { break }
    switch msg.Type {
    case "offer":
      p.negMu.Lock()
      if msg.SDP=="" { p.negMu.Unlock(); send(p,Signal{Type:"error",Error:"SDP offer required"}); continue }
      if err:=pc.SetRemoteDescription(webrtc.SessionDescription{Type:webrtc.SDPTypeOffer,SDP:msg.SDP}); err!=nil { p.negMu.Unlock(); send(p,Signal{Type:"error",Error:"invalid offer: "+err.Error()}); continue }
      p.flushICE()
      if initial {
        room.mu.RLock(); tracks:=make([]*PublishedTrack,0,len(room.tracks))
        for _,t:=range room.tracks { if t.sourceID!=p.id { tracks=append(tracks,t) } }
        room.mu.RUnlock()
        for _,t:=range tracks { p.attachTrack(t,false) }
        initial=false
      }
      answer,err:=pc.CreateAnswer(nil); if err==nil { err=pc.SetLocalDescription(answer) }
      p.negMu.Unlock()
      if err!=nil { send(p,Signal{Type:"error",Error:"could not create answer: "+err.Error()}); continue }
      send(p,Signal{Type:"answer",SDP:answer.SDP})
      p.mu.Lock(); p.ready=true; pending:=make([]*PublishedTrack,0,len(p.pending))
      for key,t:=range p.pending { pending=append(pending,t); delete(p.pending,key) }; p.mu.Unlock()
      for _,t:=range pending { p.attachTrack(t,true) }
    case "answer":
      p.negMu.Lock()
      if msg.SDP=="" { p.negMu.Unlock(); send(p,Signal{Type:"error",Error:"SDP answer required"}); continue }
      err:=pc.SetRemoteDescription(webrtc.SessionDescription{Type:webrtc.SDPTypeAnswer,SDP:msg.SDP})
      if err==nil { p.flushICE() }
      p.negMu.Unlock()
      if err!=nil { send(p,Signal{Type:"error",Error:"invalid answer: "+err.Error()}); continue }
      go p.negotiate()
    case "ice":
      if msg.Candidate!=nil { p.addICE(*msg.Candidate) }
    default:
      send(p,Signal{Type:"error",Error:"unknown signaling message type"})
    }
  }
  p.cleanup()
}
func main() {
  addr:=os.Getenv("SFU_LISTEN_ADDR"); if addr=="" { addr=":8080" }
  mux:=http.NewServeMux()
  mux.HandleFunc("/health",func(w http.ResponseWriter,_ *http.Request){w.Header().Set("Content-Type","application/json");_,_=fmt.Fprintf(w,`{"ok":true,"service":"avenix-sfu","activePeers":%d}`,activePeers.Load())})
  mux.HandleFunc("/v1/rooms/",handlePeer)
  server:=&http.Server{Addr:addr,Handler:mux,ReadHeaderTimeout:5*time.Second,IdleTimeout:60*time.Second}
  log.Printf("AVENIX SFU listening on %s",addr); log.Fatal(server.ListenAndServe())
}
