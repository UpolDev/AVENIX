package main

import (
  "os"
  "reflect"
  "testing"
  "time"

  "github.com/golang-jwt/jwt/v5"
)

func testMediaToken(secret, room string, expiry time.Time) string {
  claims:=Claims{Room:room,CanPublish:true,TokenType:"media",RegisteredClaims:jwt.RegisteredClaims{
    Issuer:"avenix-api",Subject:"test-user",Audience:jwt.ClaimStrings{"avenix-sfu"},ExpiresAt:jwt.NewNumericDate(expiry),
  }}
  token:=jwt.NewWithClaims(jwt.SigningMethodHS256,claims)
  value,_:=token.SignedString([]byte(secret))
  return value
}
func TestVerifyToken(t *testing.T) {
  secret:="test-secret-with-more-than-thirty-two-characters"
  if err:=os.Setenv("AVENIX_SFU_JWT_SECRET",secret);err!=nil{t.Fatal(err)}
  t.Cleanup(func(){_ = os.Unsetenv("AVENIX_SFU_JWT_SECRET")})
  t.Run("valid room scoped token",func(t *testing.T){
    claims,err:=verifyToken(testMediaToken(secret,"room-a",time.Now().Add(time.Minute)),"room-a")
    if err!=nil{t.Fatalf("expected valid token, got %v",err)}
    if claims.Subject!="test-user"||!claims.CanPublish{t.Fatalf("unexpected claims: %+v",claims)}
  })
  t.Run("rejects other room",func(t *testing.T){
    if _,err:=verifyToken(testMediaToken(secret,"room-a",time.Now().Add(time.Minute)),"room-b");err==nil{t.Fatal("expected room mismatch")}
  })
  t.Run("rejects expired token",func(t *testing.T){
    if _,err:=verifyToken(testMediaToken(secret,"room-a",time.Now().Add(-time.Minute)),"room-a");err==nil{t.Fatal("expected expired token")}
  })
}
func TestSplitCSV(t *testing.T){
  got:=splitCSV(" stun:one , ,turn:two ")
  want:=[]string{"stun:one","turn:two"}
  if !reflect.DeepEqual(got,want){t.Fatalf("splitCSV()=%#v want %#v",got,want)}
}
func TestMaxPeers(t *testing.T){
  _=os.Setenv("SFU_MAX_PEERS_PER_ROOM","999")
  if got:=maxPeers();got!=32{t.Fatalf("out-of-range value should default to 32, got %d",got)}
  _=os.Setenv("SFU_MAX_PEERS_PER_ROOM","12")
  if got:=maxPeers();got!=12{t.Fatalf("expected configured value 12, got %d",got)}
  _=os.Unsetenv("SFU_MAX_PEERS_PER_ROOM")
}
