"""Installer entrypoint. Downloads model files, without importing PyTorch."""
import argparse

from .catalog import download_checkpoint
from .storage import Store


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint-id", default="omnivoice")
    arguments = parser.parse_args()
    store = Store()
    download_checkpoint(store, arguments.checkpoint_id)
    print("The OmniVoice base model is ready.")


if __name__ == "__main__":
    main()
