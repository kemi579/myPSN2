#ifndef FREEDOM_LOGIN_LAUNCH_H
#define FREEDOM_LOGIN_LAUNCH_H

/* Opens only Freedom's login or account-creation destination. Returns the
 * system browser result; callers must not retry in a native UI callback. */
int freedom_login_launch(int create_account);
int freedom_friends_launch(void);

#endif
