#include "push_relay_parse.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ID "1000000000000000001"
#define OTHER "1000000000000000002"
#define SESSION "00000000-0000-4000-8000-00000000000a"
#define PARTY "{\"sessionId\":\"" SESSION "\",\"members\":[{\"accountId\":\"" ID "\"}]}"

int main(int argc, char **argv) {
    char session[37];
    const char empty[] = "{\"v2PartySessions\":[],\"v2UserPartySessions\":[],\"totalItemCount\":0}";
    assert(freedom_party_list_single(empty, sizeof(empty)-1, 2000000000000000001ULL, session) == 0);
    assert(session[0] == 0);
    const char one[] = "{\"v2PartySessions\":[],\"v2UserPartySessions\":[" PARTY "],\"totalItemCount\":1}";
    assert(freedom_party_list_single(one, sizeof(one)-1, 2000000000000000001ULL, session) == 1);
    assert(strcmp(session, SESSION) == 0);
    assert(freedom_party_list_single(one, sizeof(one)-1, 2000000000000000001ULL, session) == -1);
    const char two[] = "{\"v2UserPartySessions\":[" PARTY "," PARTY "],\"totalItemCount\":2}";
    assert(freedom_party_list_single(two, sizeof(two)-1, 2000000000000000001ULL, session) == -2);
    assert(session[0] == 0);
    const char wrong_count[] = "{\"v2UserPartySessions\":[" PARTY "],\"totalItemCount\":0}";
    assert(freedom_party_list_single(wrong_count, sizeof(wrong_count)-1, 2000000000000000001ULL, session) == -1);
    const char no_members[] = "{\"v2UserPartySessions\":[{\"sessionId\":\"" SESSION "\",\"members\":[{\"accountId\":\"" OTHER "\"}]}],\"totalItemCount\":1}";
    assert(freedom_party_list_single(no_members, sizeof(no_members)-1, 2000000000000000001ULL, session) == -1);
    const char duplicate_field[] = "{\"v2UserPartySessions\":[],\"v2UserPartySessions\":[],\"totalItemCount\":0}";
    assert(freedom_party_list_single(duplicate_field, sizeof(duplicate_field)-1, 2000000000000000001ULL, session) == -1);
    if (argc == 3) {
        char body[8193];
        FILE *file = fopen(argv[1], "rb");
        assert(file);
        size_t length = fread(body, 1, sizeof(body), file);
        assert(!ferror(file) && feof(file) && length <= 8192);
        fclose(file);
        assert(freedom_party_list_single(body, length, strtoull(argv[2], NULL, 10), session) == 1);
        assert(strlen(session) == 36);
    }
    return 0;
}
