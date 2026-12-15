package cli

import (
	"errors"
	"fmt"

	"github.com/spf13/cobra"

	"github.com/chenpey/easy_suite/easygsync/internal/cred"
)

// newLoginCmd runs the PKCE authorization-code flow over a 127.0.0.1 loopback
// listener and persists the credential through the keyring/token.enc tier.
func newLoginCmd(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "login",
		Short: "Authorize gsync against Google Drive (OAuth2 + PKCE)",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			oauth, err := app.oauthClient()
			if err != nil {
				return err
			}
			token, err := oauth.Login(cmd.Context())
			if err != nil {
				return err
			}
			backend, err := app.credentialManager().Save(token)
			if err != nil {
				return err
			}
			fmt.Fprintf(app.stdout(), "logged in (credential backend: %s)\n", backend)
			return nil
		},
	}
}

// newLogoutCmd revokes the stored token remotely and then clears the keyring and
// token.enc. It never removes config.toml, state.db or cloud data, and it needs
// no credentials.json: the revoke endpoint only takes the token.
func newLogoutCmd(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "logout",
		Short: "Revoke the Google credential and remove it locally",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			manager := app.credentialManager()
			token, backend, loadErr := manager.Load()

			var revokeErr error
			switch {
			case loadErr == nil:
				// The refresh token is the long-lived grant; the access token is
				// the fallback when only it was ever stored.
				target := token.RefreshToken
				if target == "" {
					target = token.AccessToken
				}
				revokeErr = app.revokeClient().Revoke(cmd.Context(), target)
			case errors.Is(loadErr, cred.ErrTokenNotFound):
				// Nothing stored: the local cleanup below is the whole command.
				fmt.Fprintln(app.stdout(), "not logged in: nothing to revoke")
			default:
				fmt.Fprintf(app.stderr(),
					"gsync: could not read the stored credential (%v); clearing local credentials without a remote revocation\n",
					loadErr)
			}

			if err := manager.Delete(); err != nil {
				return err
			}
			if revokeErr != nil {
				fmt.Fprintf(app.stderr(),
					"gsync: local credential removed, but the remote revocation is unconfirmed: %v\n", revokeErr)
				return fmt.Errorf("remote revocation unconfirmed: %w", revokeErr)
			}
			if loadErr == nil {
				fmt.Fprintf(app.stdout(), "logged out (credential backend: %s)\n", backend)
				return nil
			}
			if !errors.Is(loadErr, cred.ErrTokenNotFound) {
				fmt.Fprintln(app.stdout(), "logged out")
			}
			return nil
		},
	}
}
