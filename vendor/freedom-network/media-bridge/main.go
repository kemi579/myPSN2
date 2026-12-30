package main

import (
	"log"
	"net"
	"net/http"
	"os"
	"strings"
)

func main() {
	addr := os.Getenv("FREEDOM_MEDIA_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:9555"
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		log.Fatal("FREEDOM_MEDIA_LISTEN must be an IP loopback address and port")
	}
	service, err := newService(serviceConfig{
		hostingType: strings.TrimSpace(os.Getenv("FREEDOM_MEDIA_HOSTING_TYPE")),
		publicIP:    strings.TrimSpace(os.Getenv("FREEDOM_MEDIA_PUBLIC_IP")),
		internalKey: strings.TrimSpace(os.Getenv("FREEDOM_MEDIA_INTERNAL_KEY")),
	})
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("experimental media bridge listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, service))
}
