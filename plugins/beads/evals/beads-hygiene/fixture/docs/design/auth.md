# Auth design

- R1: Users log in with a password.
- R2: Access tokens refresh automatically before expiry, and a 401 triggers one refresh retry.
- R3: Users can log out, which revokes the refresh token.
